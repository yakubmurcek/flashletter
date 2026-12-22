// Every test must assert something: a test that runs code but checks nothing passes whatever the code does.
// `getBy...` queries throw when nothing matches, but they do not count; wrap them in expect(...).
import { beforeEach, expect } from 'vitest'

beforeEach(() => {
  expect.hasAssertions()
})
