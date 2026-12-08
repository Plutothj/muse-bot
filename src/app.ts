import { Hono } from 'hono'
import type { HonoBindings, HonoVariables } from '@mastra/hono'

const app = new Hono<{ Bindings: HonoBindings; Variables: HonoVariables }>()

app.get('/', (c) => {
  return c.text('Hello Hono!')
})

export default app
