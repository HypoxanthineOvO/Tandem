/** Separates execution parking from user cancellation and driver shutdown. */
import type { MaintenanceCursor, MaintenanceEvidence } from '@deepseek-ai/dsh-agent'

export class MaintenanceRetired extends Error {}

interface ParkRequest {
  readonly operation: PromiseWithResolvers<string | undefined>
  readonly parked: PromiseWithResolvers<MaintenanceEvidence>
  readonly release: PromiseWithResolvers<'thaw' | 'retire'>
  checkpoint?: MaintenanceEvidence
  reaching?: Promise<void>
}

/** One native owner can rendezvous with one Host operation at a time. */
export class AgentPark {
  private request: ParkRequest | undefined
  private parkController = new AbortController()

  get pending(): boolean { return this.request !== undefined }
  get evidence(): MaintenanceEvidence | undefined { return this.request?.checkpoint }
  get signal(): AbortSignal { return this.parkController.signal }

  requestPark(): ParkRequest {
    if (this.request !== undefined) return this.request
    this.parkController.abort()
    const request = {
      operation: Promise.withResolvers<string | undefined>(),
      parked: Promise.withResolvers<MaintenanceEvidence>(),
      release: Promise.withResolvers<'thaw' | 'retire'>(),
    }
    void request.parked.promise.catch(() => {})
    this.request = request
    return request
  }

  bind(operationId: string): Promise<MaintenanceEvidence> {
    const request = this.requestPark()
    request.operation.resolve(operationId)
    return request.parked.promise
  }

  async reach(
    cursor: MaintenanceCursor, flush: (operationId: string, cursor: MaintenanceCursor) => Promise<MaintenanceEvidence>,
  ): Promise<void> {
    const request = this.request
    if (request === undefined) return
    return await (request.reaching ??= this.checkpoint(request, cursor, flush))
  }

  private async checkpoint(request: ParkRequest, cursor: MaintenanceCursor,
    flush: (operationId: string, cursor: MaintenanceCursor) => Promise<MaintenanceEvidence>,
  ): Promise<void> {
    const operationId = await request.operation.promise
    if (operationId === undefined) return
    try {
      if (this.request !== request) return
      const checkpoint = await flush(operationId, cursor)
      if (this.request !== request) return
      request.checkpoint = checkpoint
      request.parked.resolve(checkpoint)
    } catch (error: unknown) {
      request.parked.reject(error)
    }
    if (await request.release.promise === 'retire') throw new MaintenanceRetired()
  }

  thaw(): void {
    const request = this.request
    if (request === undefined) return
    this.request = undefined
    this.parkController = new AbortController()
    request.operation.resolve(undefined)
    request.parked.reject(new Error('Maintenance operation was withdrawn'))
    request.release.resolve('thaw')
  }

  retire(): boolean {
    const request = this.request
    if (request?.checkpoint === undefined) return false
    request.release.resolve('retire')
    return true
  }
}
