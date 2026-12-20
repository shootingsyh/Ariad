import test from 'node:test';
import assert from 'node:assert/strict';
import { pruneExcessImages } from '../src/runtime/pi-agent-session-provider.js';

const img = () => ({ type: 'image', data: 'x', mimeType: 'image/png' });
const msg = parts => ({ role: 'toolResult', content: parts });

test('pruneExcessImages keeps only the most recent images', () => {
  const messages = [msg([img(), img()]), msg([{ type: 'text', text: 'hi' }, img()]), msg([img(), img(), img()])];
  const out = pruneExcessImages(messages, 3);
  const images = out.flatMap(m => m.content).filter(p => p.type === 'image');
  assert.equal(images.length, 3);
  assert.equal(out[0].content[0].type, 'text');
  assert.equal(out[2].content[2].type, 'image');
});

test('pruneExcessImages is a no-op under the limit', () => {
  const messages = [msg([img()])];
  assert.equal(pruneExcessImages(messages, 8), messages);
});
