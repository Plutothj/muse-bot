import { Knowledge, knowledgeMemoryScopes } from '@mastra/core/knowledge';
import { ModelRouterEmbeddingModel } from '@mastra/core/llm';
import { MastraCompositeStore } from '@mastra/core/storage';
import { LibSQLStore, LibSQLVector } from '@mastra/libsql';

const dbUrl = process.env.KNOWLEDGE_DB_URL ?? 'file:./knowledge.db';

export const PERSONAL_SCOPE = 'docs:personal';

export const personalKnowledge = new Knowledge({
  id: 'personal-knowledge',
  storage: new MastraCompositeStore({
    id: 'knowledge-storage',
    default: new LibSQLStore({ id: 'knowledge-store', url: dbUrl }),
  }),
  vector: new LibSQLVector({ id: 'knowledge-vector', url: dbUrl }),
  embedder: new ModelRouterEmbeddingModel(
    process.env.KNOWLEDGE_EMBEDDING_MODEL ?? 'tencent-tokenhub/kinfra-text-embedding-4b',
  ),
  scopes: {
    ...knowledgeMemoryScopes(),
    'docs:$name': {
      description: 'Document collections.',
      access: [{ principal: 'self', role: 'owner' }],
    },
    [PERSONAL_SCOPE]: {
      description: 'Personal knowledge base for uploaded documents and notes.',
    },
  },
  tools: { read: true, write: true },
});

export async function ingestUploadedText(fileId: string, name: string, body: string): Promise<void> {
  await personalKnowledge.upsertPage({
    scope: PERSONAL_SCOPE,
    path: `uploads/${fileId}`,
    name,
    body,
    author: 'upload',
  });
}
