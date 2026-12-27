import type { TermoApi } from '../../shared/api'

declare global {
  interface Window {
    termo: TermoApi
  }
}
