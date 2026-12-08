import { Hono } from 'hono';
import type { HonoBindings, HonoVariables } from '@mastra/hono';

import {
  activeSkills,
  crystallizeSkills,
  disableSkill,
  getSkillByCommand,
  listSkills,
  listTraces,
  promoteSkill,
  reviseSkill,
} from '../services/skillCrystallizer.js';
import type { UserSkillStatus } from '../types/audit.js';

const skills = new Hono<{ Bindings: HonoBindings; Variables: HonoVariables }>();

skills.get('/', async (c) => {
  const status = c.req.query('status') as UserSkillStatus | undefined;
  return c.json({ items: await listSkills(status) });
});

/** Storefront for the composer's slash overlay. */
skills.get('/active', async (c) => c.json({ items: await activeSkills() }));

skills.get('/traces', async (c) => c.json({ items: await listTraces(Number(c.req.query('limit') ?? 100)) }));

skills.get('/command/:command', async (c) => {
  const skill = await getSkillByCommand(c.req.param('command'));
  if (!skill) return c.json({ error: 'skill not found' }, 404);
  return c.json(skill);
});

skills.post('/:id/promote', async (c) => {
  const skill = await promoteSkill(c.req.param('id'));
  if (!skill) return c.json({ error: 'skill not found' }, 404);
  return c.json(skill);
});

skills.post('/:id/disable', async (c) => {
  const skill = await disableSkill(c.req.param('id'));
  if (!skill) return c.json({ error: 'skill not found' }, 404);
  return c.json(skill);
});

/** User correction while using a skill → instruction version bump. */
skills.post('/:id/revise', async (c) => {
  const body = await c.req.json<{ note?: string }>().catch(() => ({}) as { note?: string });
  if (!body.note) return c.json({ error: 'note is required' }, 400);
  const skill = await reviseSkill({ id: c.req.param('id'), note: body.note });
  if (!skill) return c.json({ error: 'skill not found' }, 404);
  return c.json(skill);
});

/** Manual trigger, mostly for diagnostics; cron runs this at 03:00. */
skills.post('/crystallize', async (c) => {
  const result = await crystallizeSkills();
  return c.json({ created: result.created, items: result.candidates });
});

export default skills;
