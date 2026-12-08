import type { LiveContextSnapshot } from '../types/context.js';

let latest: LiveContextSnapshot | null = null;

export function setLiveSnapshot(snapshot: LiveContextSnapshot): void {
  latest = snapshot;
}

export function getLiveSnapshot(): LiveContextSnapshot | null {
  return latest;
}
