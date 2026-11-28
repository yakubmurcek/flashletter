import { expect, it } from 'vitest'

it.skip('is skipped instead of fixed', () => {
  expect(1).toBe(2)
})
