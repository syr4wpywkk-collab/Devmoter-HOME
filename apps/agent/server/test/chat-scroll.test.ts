import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createTranscriptFollower, isNearBottom } from '../../web/src/views/chat-scroll.js';

function box(scrollHeight: number, scrollTop: number, clientHeight: number) {
  return { scrollHeight, scrollTop, clientHeight };
}

describe('chat transcript scrolling', () => {
  it('treats positions within the bottom threshold as following, and positions above it as reading', () => {
    expect(isNearBottom(box(1000, 720, 200))).toBe(true);
    expect(isNearBottom(box(1000, 719, 200))).toBe(false);
    expect(isNearBottom(box(100, 0, 200)), 'short transcripts are already at the bottom').toBe(true);
  });

  it('does not steal a reading position while streaming, and resumes following at the bottom', () => {
    const follower = createTranscriptFollower();
    const transcript = box(1000, 100, 200);

    expect(follower.noteScroll(transcript)).toBe(false);
    follower.reconcile(transcript);
    expect(transcript.scrollTop, 'reconcile must not move a user who scrolled up').toBe(100);

    transcript.scrollTop = 750;
    expect(follower.noteScroll(transcript)).toBe(true);
    follower.reconcile(transcript);
    expect(transcript.scrollTop, 'a user at the bottom keeps following new streamed text').toBe(1000);
  });

  it('an explicit send pins the transcript to the newest content again', () => {
    const follower = createTranscriptFollower();
    const transcript = box(1000, 100, 200);
    follower.noteScroll(transcript);
    expect(follower.isFollowing()).toBe(false);

    follower.pin();
    follower.reconcile(transcript);
    expect(transcript.scrollTop).toBe(1000);
  });

  it('ChatView wires the follower to streaming updates instead of unconditional scrollIntoView', () => {
    const source = readFileSync(fileURLToPath(new URL('../../web/src/views/ChatView.tsx', import.meta.url)), 'utf8');
    expect(source).toContain('createTranscriptFollower');
    expect(source).toContain('follower.noteScroll(box)');
    expect(source).toContain('followerRef.current?.reconcile(box)');
    expect(source).toContain('[messages, live?.text, live?.items.length]');
    expect(source).not.toContain('scrollIntoView');
  });
});
