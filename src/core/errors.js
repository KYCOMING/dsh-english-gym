/** Typed service error with HTTP status metadata. */

export class HttpError extends Error {
  constructor(status, message, extra = null) {
    super(message)
    this.name = 'HttpError'
    this.status = Number(status) || 500
    if (extra && typeof extra === 'object') {
      Object.assign(this, extra)
    }
  }
}
