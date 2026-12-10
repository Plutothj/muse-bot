export type MemoryFactCategory =
  | 'identity'
  | 'preference'
  | 'relationship'
  | 'important_date'
  | 'habit'
  | 'project';

export type MemoryEpisodeCategory = 'task' | 'event' | 'health' | 'finance' | 'chat_summary';

export type MemoryFact = {
  id: string;
  category: MemoryFactCategory;
  factKey: string;
  content: string;
  confidence: number;
  visibility: 'private' | 'shareable';
  sourceRef?: string;
  status: 'active' | 'superseded' | 'deleted';
  supersededBy?: string;
  updatedAt: string;
};

export type MemoryEpisode = {
  id: string;
  summary: string;
  category: MemoryEpisodeCategory;
  sourceThreadId?: string;
  importance: number;
  occurredAt: string;
  expiresAt?: string;
};

export type MemoryCandidate = {
  category: MemoryFactCategory;
  factKey: string;
  content: string;
  confidence?: number;
  visibility?: 'private' | 'shareable';
};
