import { serve } from '@hono/node-server'
import { MastraServer } from '@mastra/hono'
import app from './app.js'
import { mastra } from './mastra/index.js'

const server = new MastraServer({ app, mastra })

await server.init()

serve({
  fetch: app.fetch,
  port: Number(process.env.PORT ?? 3000)
}, (info) => {
  console.log(`Server is running on http://localhost:${info.port}`)
})
