import { readBody, sendJson, sendSse, startSse } from '#host/http.js'

export function createPhraseRoutes({ phrase, getSummary }) {
  return [
    {
      method: 'POST',
      path: '/next',
      handler: async ({ req, res }) => {
        const body = await readBody(req)
        return sendJson(res, 200, await phrase.nextQuestion({ sessionId: body && body.sessionId }))
      },
    },
    {
      method: 'POST',
      path: '/next/stream',
      handler: async ({ req, res }) => {
        const body = await readBody(req)
        const ac = new AbortController()
        const onClose = () => {
          if (!res.writableEnded) ac.abort()
        }
        if (typeof res.on === 'function') res.on('close', onClose)
        startSse(res)
        try {
          const card = await phrase.nextQuestion({
            sessionId: body && body.sessionId,
            signal: ac.signal,
            onThinking: () => {
              if (!ac.signal.aborted) sendSse(res, 'status', { stage: 'thinking' })
            },
            onRetrying: () => {
              if (!ac.signal.aborted) sendSse(res, 'status', { stage: 'retrying' })
            },
            onSource: (source) => {
              if (!ac.signal.aborted) sendSse(res, 'meta', { source })
            },
            onZh: (zh, done) => {
              if (!ac.signal.aborted) sendSse(res, 'zh', { zh, done: !!done })
            },
          })
          if (!ac.signal.aborted && !res.writableEnded && !res.destroyed) {
            sendSse(res, 'done', card)
          }
        } catch (err) {
          if (!ac.signal.aborted && !res.writableEnded && !res.destroyed) {
            sendSse(res, 'error', { error: (err && err.message) || String(err) })
          }
        } finally {
          if (typeof res.off === 'function') res.off('close', onClose)
          else if (typeof res.removeListener === 'function') res.removeListener('close', onClose)
          if (!res.writableEnded && !res.destroyed) res.end()
        }
      },
    },
    {
      method: 'POST',
      path: '/check',
      handler: async ({ req, res }) => {
        const body = await readBody(req)
        const result = await phrase.checkAnswer(body || {})
        return sendJson(res, 200, { ...result, summary: getSummary() })
      },
    },
    {
      method: 'POST',
      path: '/phrase/explain',
      handler: async ({ req, res }) => {
        const body = await readBody(req)
        return sendJson(res, 200, await phrase.explainPhrase(body || {}))
      },
    },
    {
      method: 'POST',
      path: '/phrase/chunk/next',
      handler: async ({ req, res }) => {
        const body = await readBody(req)
        return sendJson(res, 200, phrase.nextChunk(body || {}))
      },
    },
    {
      method: 'POST',
      path: '/phrase/chunk/check',
      handler: async ({ req, res }) => {
        const body = await readBody(req)
        const result = phrase.checkChunk(body || {})
        return sendJson(res, 200, { ...result, summary: getSummary() })
      },
    },
    {
      method: 'POST',
      path: '/phrase/chunk/master',
      handler: async ({ req, res }) => {
        const body = await readBody(req)
        return sendJson(res, 200, phrase.masterChunk(body || {}))
      },
    },
  ]
}
