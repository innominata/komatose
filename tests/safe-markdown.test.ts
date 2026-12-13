import test from 'node:test';
import assert from 'node:assert/strict';
import { renderSafeMarkdown, sanitizeHtml } from '../src/lib/safeMarkdown';

test('sanitizeHtml blocks nested/reconstructed tags and script contents', () => {
	const nestedImg = sanitizeHtml('<<b>img src=x onerror=alert(1)>');
	assert.doesNotMatch(nestedImg, /<img/i);
	assert.doesNotMatch(nestedImg, /onerror/i);

	const nestedSvg = sanitizeHtml('<<span>svg onload=alert(1)></<span>svg>');
	assert.doesNotMatch(nestedSvg, /<svg/i);
	assert.doesNotMatch(nestedSvg, /onload/i);

	const scriptBlock = sanitizeHtml('<p>ok</p><script>alert(1)</script><style>body{display:none}</style>');
	assert.equal(scriptBlock, '<p>ok</p>');
});

test('renderSafeMarkdown strips unsafe links and preserves safe GFM', () => {
	const unsafe = renderSafeMarkdown('[click](javascript:alert(1))\n\n<<b>img src=x onerror=alert(1)>');
	assert.doesNotMatch(unsafe, /javascript:/i);
	assert.doesNotMatch(unsafe, /<img/i);

	const safe = renderSafeMarkdown('**Bold** and [docs](https://example.com/a)');
	assert.match(safe, /<strong>Bold<\/strong>/);
	assert.match(safe, /<a href="https:\/\/example\.com\/a">docs<\/a>/);
});
