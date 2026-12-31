// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, test } from 'vitest'
import { compareRecordings, compile, recordAsync } from '../../core/index'
import { EXAMPLES } from '../examples'
import { memoryStorage } from '../lib/storage'
import { StudioProvider } from '../state/context'
import { STORAGE_KEYS } from '../state/defaults'
import { ManualScheduler } from '../state/scheduler'
import { createStudioStore } from '../state/store'
import { Header } from './Header'
import { Hint } from './Hint'
import { Tour } from './Tour'

afterEach(cleanup)

function setup(dismissed = false) {
  const store = createStudioStore(
    {
      engine: { compile, recordAsync, compare: compareRecordings },
      storage: memoryStorage(dismissed ? { [STORAGE_KEYS.hintDismissed]: 'true' } : {}),
      scheduler: new ManualScheduler(),
      examples: EXAMPLES,
    },
    { sharedSource: null },
  )
  render(
    <StudioProvider store={store}>
      <Header />
      <Hint />
      <Tour />
    </StudioProvider>,
  )
  return store
}

const card = () => screen.queryByRole('region', { name: /^Tour/ })
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name })
const ready = () => waitFor(() => expect(button('Next').disabled).toBe(false))

describe('Tour', () => {
  test('starts from the hint, takes the focus and takes the hint’s place', async () => {
    setup()
    fireEvent.click(button('Take the tour'))
    expect(card()?.textContent).toContain('Tour 1 of 3')
    expect(document.activeElement).toBe(card())
    expect(screen.queryByRole('note')).toBeNull()
    // Going on needs the recording the steps are about.
    expect(button('Next').disabled).toBe(true)
    await ready()
  })

  test('says what happened once the step was tried, and offers the pen’s place back', async () => {
    // Arrange
    const store = setup()
    fireEvent.click(button('Take the tour'))
    await ready()

    // Act, Assert
    act(() => store.getState().seek(10))
    expect(card()?.textContent).toContain('all back at that step')
    fireEvent.click(button('Next'))
    const { time } = store.getState()
    expect(screen.queryByRole('button', { name: 'Put the pen back' })).toBeNull()
    act(() => store.getState().seek(0))
    fireEvent.click(button('Put the pen back'))
    expect(store.getState().time).toBe(time)
  })

  test('says so when the what-if did not save the run', async () => {
    // Arrange
    const store = setup()
    fireEvent.click(button('Take the tour'))
    await ready()
    fireEvent.click(button('Next'))
    fireEvent.click(button('Next'))
    const { recording, time } = store.getState()
    const total = recording!
      .stateAt(time)
      .frames.flatMap((frame) => frame.locals)
      .find((local) => local.name === 'total')!

    // Act
    await act(() => store.getState().forkWhatIf(total.target, 1, 'total'))

    // Assert
    expect(card()?.textContent).toContain('still fails the check')
    fireEvent.click(button('Finish'))
    expect(card()).toBeNull()
  })

  test.each([
    ['its button', () => fireEvent.click(button('Close the tour'))],
    ['Escape', () => fireEvent.keyDown(card()!, { key: 'Escape' })],
  ])('%s closes it for good', async (_name, close) => {
    const store = setup()
    fireEvent.click(button('Take the tour'))
    await ready()
    close()
    expect(card()).toBeNull()
    expect(store.getState().hintDismissed).toBe(true)
    expect(screen.queryByRole('button', { name: 'Take the tour' })).toBeNull()
  })

  test('opens again from the help dialog', async () => {
    setup(true)
    expect(screen.queryByRole('button', { name: 'Take the tour' })).toBeNull()
    fireEvent.click(button('Help and shortcuts'))
    fireEvent.click(button('Take the tour'))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(card())
    await ready()
  })
})
