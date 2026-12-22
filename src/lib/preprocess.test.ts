import { describe, expect, it } from 'vitest';
import type { Comment } from './comments';
import { buildRef } from './grounding';
import type { ExtractedComment } from './page-content';
import {
	formatCommentsForPrompt,
	formatPageCommentsForPrompt,
	preprocessComments,
	selectPageCommentsForBudget,
} from './preprocess';

function makeComment(overrides: Partial<Comment> = {}): Comment {
	const merged = {
		id: '1',
		author: 'user',
		text: 'This is a test comment with enough text',
		score: 10,
		depth: 0,
		platform: 'hn' as const,
		...overrides,
	};
	// Keep the ref consistent with id/platform so fixtures stay realistic.
	return { ...merged, ref: overrides.ref ?? buildRef(merged.platform, merged.id) };
}

describe('preprocessComments', () => {
	it('limits to maxComments', () => {
		const comments = Array.from({ length: 50 }, (_, i) => makeComment({ id: String(i), score: i }));
		const result = preprocessComments(comments, { maxComments: 10 });
		expect(result.length).toBeLessThanOrEqual(10);
	});

	it('filters out very short comments', () => {
		const comments = [
			makeComment({ text: 'short' }),
			makeComment({ text: 'This is long enough to pass' }),
		];
		const result = preprocessComments(comments);
		expect(result).toHaveLength(1);
	});

	it('truncates long comments', () => {
		const longText = 'a'.repeat(600);
		const comments = [makeComment({ text: longText })];
		const result = preprocessComments(comments);
		expect(result[0].text.length).toBeLessThan(310);
		expect(result[0].text).toMatch(/\.\.\.$/);
	});

	it('balances across platforms', () => {
		const hnComments = Array.from({ length: 30 }, (_, i) =>
			makeComment({ id: `hn-${i}`, platform: 'hn', score: 100 + i }),
		);
		const redditComments = Array.from({ length: 10 }, (_, i) =>
			makeComment({ id: `reddit-${i}`, platform: 'reddit', score: 50 + i }),
		);
		const result = preprocessComments([...hnComments, ...redditComments], { maxComments: 20 });

		const hnCount = result.filter((c) => c.platform === 'hn').length;
		const redditCount = result.filter((c) => c.platform === 'reddit').length;

		// Reddit should get at least minimum allocation, not be drowned out
		expect(redditCount).toBeGreaterThanOrEqual(3);
		expect(hnCount).toBeGreaterThan(redditCount); // but HN has more comments so gets more
	});

	it('spends 70% of the budget on the top comments and spreads the rest over the lower ranks', () => {
		const comments = Array.from({ length: 100 }, (_, i) =>
			makeComment({ id: String(i), score: 100 - i }),
		);
		const scores = preprocessComments(comments, { maxComments: 10 }).map((c) => c.score);

		expect(scores.slice(0, 7)).toEqual([100, 99, 98, 97, 96, 95, 94]);
		// One from each third of the 93 comments left (scores 93 to 1).
		expect(scores.slice(7)).toEqual([78, 47, 16]);
	});

	it('reaches comments with no replies on HN, where most scores are 0', () => {
		const comments = Array.from({ length: 200 }, (_, i) =>
			makeComment({ id: String(i), score: Math.max(0, 80 - i), platform: 'hn' }),
		);
		const result = preprocessComments(comments, { maxComments: 75 });

		expect(result).toHaveLength(75);
		expect(result.filter((c) => c.score === 0).length).toBeGreaterThan(10);
	});

	it('never picks a comment twice', () => {
		for (const total of [11, 12, 37, 74, 76, 101]) {
			const comments = Array.from({ length: total }, (_, i) =>
				makeComment({ id: String(i), score: total - i }),
			);
			for (const maxComments of [10, 75, 100]) {
				const ids = preprocessComments(comments, { maxComments }).map((c) => c.id);
				expect(new Set(ids).size).toBe(ids.length);
				expect(ids).toHaveLength(Math.min(total, maxComments));
			}
		}
	});
});

describe('formatCommentsForPrompt', () => {
	it('groups comments by platform with labels', () => {
		const comments = [
			makeComment({ author: 'alice', text: 'Great!', score: 42, platform: 'hn' }),
			makeComment({ author: 'bob', text: 'Interesting', score: 10, platform: 'reddit' }),
		];
		const text = formatCommentsForPrompt(comments);
		expect(text).toContain('--- Hacker News');
		expect(text).toContain('--- Reddit');
		expect(text).toContain('[42 replies] alice: Great!');
		expect(text).toContain('[10 pts] bob: Interesting');
	});

	it('labels HN scores as replies, since HN publishes no comment points', () => {
		const text = formatCommentsForPrompt([
			makeComment({ platform: 'hn', author: 'alice', score: 1, text: 'One reply' }),
		]);
		expect(text).toContain('[1 reply] alice: One reply');
		expect(text).not.toContain('pts');
	});

	it('includes Lobsters section', () => {
		const comments = [makeComment({ platform: 'lobsters', author: 'charlie', score: 5 })];
		const text = formatCommentsForPrompt(comments);
		expect(text).toContain('--- Lobsters');
	});

	it('prefixes each line with the comment ref the model must copy back', () => {
		const comments = [
			makeComment({ id: '44239571', platform: 'hn', author: 'alice', score: 42, text: 'Great!' }),
			makeComment({ id: '1nooby', platform: 'lobsters', author: 'mxey', score: 15, text: 'Hmm' }),
		];
		const text = formatCommentsForPrompt(comments);
		expect(text).toContain('[hn:44239571] [42 replies] alice: Great!');
		expect(text).toContain('[lo:1nooby] [15 pts] mxey: Hmm');
	});
});

describe('formatPageCommentsForPrompt', () => {
	it('formats comments with author and score', () => {
		const comments: ExtractedComment[] = [
			{ author: 'alice', text: 'Great article', score: 5 },
			{ text: 'Anonymous comment' },
		];
		const result = formatPageCommentsForPrompt(comments);
		expect(result).toContain('[5 pts] alice: Great article');
		expect(result).toContain('Anonymous comment');
	});

	it('truncates to token budget', () => {
		const comments: ExtractedComment[] = Array.from({ length: 100 }, (_, i) => ({
			text: `This is comment number ${i} with some substantial text to fill the budget`,
			author: `user${i}`,
		}));
		const result = formatPageCommentsForPrompt(comments, 100); // 100 tokens = 400 chars
		expect(result.length).toBeLessThanOrEqual(400);
	});

	it('prefixes each comment with its pg ref', () => {
		const comments: ExtractedComment[] = [
			{ author: 'alice', text: 'Great article', score: 5 },
			{ text: 'Anonymous comment' },
		];
		const result = formatPageCommentsForPrompt(comments);
		expect(result).toContain('[pg:0] [5 pts] alice: Great article');
		expect(result).toContain('[pg:1] Anonymous comment');
	});

	// Matrix 10 — budget truncation must never split a [pg:N] marker.
	it('drops whole comments rather than cutting inside a marker', () => {
		const comments: ExtractedComment[] = Array.from({ length: 100 }, (_, i) => ({
			text: `This is comment number ${i} with some substantial text to fill the budget`,
			author: `user${i}`,
		}));
		const result = formatPageCommentsForPrompt(comments, 100);

		expect(result.length).toBeLessThanOrEqual(400);
		for (const line of result.split('\n').filter(Boolean)) {
			expect(line).toMatch(/^\[pg:\d+\] /);
		}
	});
});

describe('selectPageCommentsForBudget', () => {
	it('keeps the original array position as the ref index', () => {
		const comments: ExtractedComment[] = [{ text: 'a' }, { text: 'b' }, { text: 'c' }];
		expect(selectPageCommentsForBudget(comments).map((e) => e.index)).toEqual([0, 1, 2]);
	});

	it('truncates a long page comment to the platform comment length', () => {
		// Extractors cap how many comments they return, not how long each one is.
		const [entry] = selectPageCommentsForBudget([{ text: 'x'.repeat(5000) }]);
		expect(entry.comment.text).toHaveLength(303); // 300 + the "..." marker
		expect(entry.comment.text.endsWith('...')).toBe(true);
	});

	it('returns nothing when the budget cannot fit a single comment', () => {
		expect(selectPageCommentsForBudget([{ text: 'x'.repeat(100) }], 1)).toEqual([]);
	});

	it('returns entries whose formatted length stays inside the budget', () => {
		const comments: ExtractedComment[] = Array.from({ length: 50 }, (_, i) => ({
			text: `comment ${i} with a reasonable amount of text in it`,
		}));
		const selected = selectPageCommentsForBudget(comments, 50); // 200 chars
		expect(selected.length).toBeGreaterThan(0);
		expect(selected.length).toBeLessThan(comments.length);
		expect(formatPageCommentsForPrompt(comments, 50).length).toBeLessThanOrEqual(200);
	});
});
