export interface ScrollBox {
  scrollHeight: number;
  scrollTop: number;
  clientHeight: number;
}

export const TRANSCRIPT_BOTTOM_THRESHOLD_PX = 80;

export function isNearBottom(box: ScrollBox, thresholdPx = TRANSCRIPT_BOTTOM_THRESHOLD_PX): boolean {
  return box.scrollHeight - box.scrollTop - box.clientHeight <= thresholdPx;
}

/**
 * Framework-independent follow-latest state for a scrolling transcript.
 * Streaming may pin the view only while the user is already near the bottom;
 * scrolling back up is an explicit reading position and must not be stolen.
 */
export function createTranscriptFollower(thresholdPx = TRANSCRIPT_BOTTOM_THRESHOLD_PX) {
  let following = true;
  return {
    isFollowing: () => following,
    noteScroll(box: ScrollBox): boolean {
      following = isNearBottom(box, thresholdPx);
      return following;
    },
    pin(): void {
      following = true;
    },
    reconcile<T extends ScrollBox>(box: T): T {
      if (following) box.scrollTop = box.scrollHeight;
      return box;
    },
  };
}
