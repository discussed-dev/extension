import type { Comment } from './comments';
import { type PageCommentEntry, buildRef } from './grounding';
import type { ExtractedComment } from './page-content';
import type { Platform } from './types';

const MAX_COMMENT_LENGTH = 300;
const PLATFORMS: Platform[] = ['hn', 'reddit', 'lobsters'];

export interface PreprocessOptions {
	maxComments: number;
}

/**
 * Sample comments with platform balance and score diversity.
 *
 * Instead of global top-N by score (which biases toward one platform),
 * allocate budget per platform proportional to comment count, then
 * within each platform take the highest-scored comments plus an even spread
 * of the lower-ranked ones, where minority views tend to sit.
 */
export function preprocessComments(
	comments: Comment[],
	options: PreprocessOptions = { maxComments: 40 },
): Comment[] {
	// Filter out very short or empty comments
	const viable = comments.filter((c) => c.text.length > 10);
	if (viable.length === 0) return [];

	// Group by platform
	const byPlatform = new Map<string, Comment[]>();
	for (const c of viable) {
		const group = byPlatform.get(c.platform) ?? [];
		group.push(c);
		byPlatform.set(c.platform, group);
	}

	// Allocate budget proportionally, minimum 3 per platform if available
	const totalBudget = Math.min(options.maxComments, viable.length);
	const activePlatforms = PLATFORMS.filter((p) => (byPlatform.get(p)?.length ?? 0) > 0);
	const minPerPlatform = Math.min(3, Math.floor(totalBudget / activePlatforms.length));

	const allocations = new Map<string, number>();
	let remaining = totalBudget;

	// First pass: guarantee minimum
	for (const p of activePlatforms) {
		const count = byPlatform.get(p)?.length ?? 0;
		const alloc = Math.min(minPerPlatform, count);
		allocations.set(p, alloc);
		remaining -= alloc;
	}

	// Second pass: distribute remainder proportionally
	if (remaining > 0) {
		const totalViable = activePlatforms.reduce((s, p) => s + (byPlatform.get(p)?.length ?? 0), 0);
		for (const p of activePlatforms) {
			const count = byPlatform.get(p)?.length ?? 0;
			const extra = Math.min(
				Math.floor((count / totalViable) * remaining),
				count - (allocations.get(p) ?? 0),
			);
			allocations.set(p, (allocations.get(p) ?? 0) + extra);
		}
	}

	// Sample from each platform: 70% top-score, 30% spread evenly over the lower ranks
	const sampled: Comment[] = [];
	for (const p of activePlatforms) {
		const group = byPlatform.get(p) ?? [];
		const budget = allocations.get(p) ?? 0;
		if (budget === 0) continue;

		const sorted = [...group].sort((a, b) => b.score - a.score);
		const topCount = Math.ceil(budget * 0.7);

		sampled.push(
			...sorted.slice(0, topCount),
			...evenlySpaced(sorted.slice(topCount), budget - topCount),
		);
	}

	// Truncate long comments
	return sampled.map((c) => ({ ...c, text: truncateComment(c.text) }));
}

/** `count` items from the middle of equal-sized slices of `items`, in order. */
function evenlySpaced<T>(items: T[], count: number): T[] {
	if (count >= items.length) return items;
	const step = items.length / count;
	return Array.from({ length: count }, (_, i) => items[Math.floor((i + 0.5) * step)]);
}

function truncateComment(text: string): string {
	return text.length > MAX_COMMENT_LENGTH ? `${text.slice(0, MAX_COMMENT_LENGTH)}...` : text;
}

/** HN publishes no comment points, so an HN comment's score is its reply count (see comments.ts). */
function scoreLabel(c: Comment): string {
	if (c.platform === 'hn') return `${c.score} ${c.score === 1 ? 'reply' : 'replies'}`;
	return `${c.score} pts`;
}

export function formatCommentsForPrompt(comments: Comment[]): string {
	// Group by platform for structured input
	const byPlatform = new Map<string, Comment[]>();
	for (const c of comments) {
		const group = byPlatform.get(c.platform) ?? [];
		group.push(c);
		byPlatform.set(c.platform, group);
	}

	const PLATFORM_LABELS: Record<string, string> = {
		hn: 'Hacker News',
		reddit: 'Reddit',
		lobsters: 'Lobsters',
	};

	const sections: string[] = [];
	for (const [platform, group] of byPlatform) {
		const label = PLATFORM_LABELS[platform] ?? platform;
		// The ref prefix is what the model copies back as a citation marker.
		const lines = group
			.map((c) => `[${c.ref}] [${scoreLabel(c)}] ${c.author}: ${c.text}`)
			.join('\n\n');
		sections.push(`--- ${label} (${group.length} comments) ---\n\n${lines}`);
	}

	return sections.join('\n\n');
}

const PAGE_COMMENT_TOKEN_BUDGET = 2000;
const PAGE_COMMENT_SEPARATOR = '\n\n';

function formatPageCommentLine(entry: PageCommentEntry): string {
	const { index, comment } = entry;
	const author = comment.author ? `${comment.author}: ` : '';
	const score = comment.score != null ? `[${comment.score} pts] ` : '';
	return `[${buildRef('page', String(index))}] ${score}${author}${comment.text}`;
}

/**
 * Fit page comments into a token budget by dropping whole comments from the
 * bottom, never by cutting mid-line. Truncating the joined text instead could
 * land inside a `[pg:N]` marker and feed `[pg:1` to the model.
 *
 * Each entry keeps its position in the original extracted array — that index is
 * the ref, so it must not be renumbered when comments are dropped.
 *
 * Text is truncated to the same length as platform comments. The extractors cap
 * how many comments they return but not how long each one is, and an uncapped
 * page comment would both dominate the budget and land verbatim in a citation
 * quote — which is rendered in a chip popover and persisted in the cache.
 */
export function selectPageCommentsForBudget(
	comments: ExtractedComment[],
	tokenBudget: number = PAGE_COMMENT_TOKEN_BUDGET,
): PageCommentEntry[] {
	const maxChars = Math.max(0, tokenBudget) * 4;
	const selected: PageCommentEntry[] = [];
	let used = 0;

	for (const [index, comment] of comments.entries()) {
		const entry: PageCommentEntry = {
			index,
			comment: { ...comment, text: truncateComment(comment.text) },
		};
		const cost =
			formatPageCommentLine(entry).length +
			(selected.length === 0 ? 0 : PAGE_COMMENT_SEPARATOR.length);
		if (used + cost > maxChars) break;
		used += cost;
		selected.push(entry);
	}

	return selected;
}

/** Render entries already chosen by selectPageCommentsForBudget. */
export function formatPageCommentEntries(entries: PageCommentEntry[]): string {
	return entries.map(formatPageCommentLine).join(PAGE_COMMENT_SEPARATOR);
}

export function formatPageCommentsForPrompt(
	comments: ExtractedComment[],
	tokenBudget: number = PAGE_COMMENT_TOKEN_BUDGET,
): string {
	return formatPageCommentEntries(selectPageCommentsForBudget(comments, tokenBudget));
}
