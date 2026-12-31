// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, test } from 'vitest'
import { compile, MAX_TRACE_INPUT_LENGTH } from '../../core/index'
import { memoryStorage } from '../lib/storage'
import { StudioProvider } from '../state/context'
import { ManualScheduler } from '../state/scheduler'
import { createStudioStore } from '../state/store'
import { scriptedEngine } from '../state/testing'
import { Console } from './Console'
import { inputFromFile, inputSize } from './ProgramInput'

afterEach(cleanup)

/** The Console of a studio whose program is `source`, compiled for real, with `input`. */
function consoleOf(source: string, input = '') {
  const store = createStudioStore(
    {
      engine: scriptedEngine(),
      storage: memoryStorage(),
      scheduler: new ManualScheduler(),
      examples: [],
    },
    { sharedSource: source, sharedInput: input },
  )
  store.setState({ compile: compile(source) })
  render(
    <StudioProvider store={store}>
      <Console />
    </StudioProvider>,
  )
  return store
}

const box = () => screen.queryByRole<HTMLTextAreaElement>('textbox', { name: /program reads/ })
const file = (content: string | Uint8Array<ArrayBuffer>, name = 'data.txt') =>
  new File([content], name)

describe('the input box in the console', () => {
  test('shows for a program that reads input, and for no other', () => {
    consoleOf('print(input())\n')
    expect(box()?.value).toBe('')
    expect(screen.getByText('Empty')).toBeTruthy()
    cleanup()
    consoleOf('print("input()")\n')
    expect(box()).toBeNull()
  })

  test('shows an input the program does not read, and says so', () => {
    consoleOf('print(1)\n', 'spare\n')
    expect(box()?.value).toBe('spare\n')
    expect(screen.getByText(/does not read its input/)).toBeTruthy()
  })

  test('typing changes the program’s input', () => {
    const store = consoleOf('print(input())\n')
    fireEvent.change(box()!, { target: { value: 'a\nb' } })
    expect(store.getState().input).toBe('a\nb')
    expect(screen.getByText('2 lines')).toBeTruthy()
  })

  test('stays under the cursor when it is emptied, until the focus leaves', () => {
    // Arrange
    const store = consoleOf('print(1)\n', 'spare\n')

    // Act
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))

    // Assert
    expect(store.getState().input).toBe('')
    expect(document.activeElement).toBe(box())
    fireEvent.blur(box()!)
    expect(box()).toBeNull()
  })

  test('folds away and back', () => {
    consoleOf('print(input())\n')
    const toggle = screen.getByRole('button', { name: 'Input' })
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(toggle)
    expect(box()).toBeNull()
    fireEvent.click(toggle)
    expect(box()).toBeTruthy()
  })

  test('takes a chosen file, and a dropped one', async () => {
    const store = consoleOf('print(input())\n')
    fireEvent.change(screen.getByTestId('program-input-file'), {
      target: { files: [file('from a file\n')] },
    })
    await waitFor(() => expect(store.getState().input).toBe('from a file\n'))
    fireEvent.drop(box()!, { dataTransfer: { files: [file('dropped\n')], types: ['Files'] } })
    await waitFor(() => expect(store.getState().input).toBe('dropped\n'))
  })

  test('says why a file cannot be used and keeps the input there was', async () => {
    const store = consoleOf('print(input())\n', 'kept\n')
    fireEvent.drop(box()!, {
      dataTransfer: { files: [file(new Uint8Array([0xff, 0xfe, 0]), 'a.png')], types: ['Files'] },
    })
    expect(await screen.findByText('a.png is not a text file in UTF-8')).toBeTruthy()
    expect(store.getState().input).toBe('kept\n')
  })
})

describe('inputFromFile', () => {
  test('refuses text over the limit and binary data', async () => {
    const long = await inputFromFile(file('x'.repeat(MAX_TRACE_INPUT_LENGTH + 1)))
    expect(!long.ok && long.error).toMatch(/longer than 1,000,000 characters/)
    const huge = await inputFromFile({ ...file(''), name: 'big', size: 1e10 })
    expect(!huge.ok && huge.error).toMatch(/^big is longer/)
    const binary = await inputFromFile(file('a\0b'))
    expect(!binary.ok && binary.error).toBe('data.txt is not a text file')
  })
})

test('inputSize counts lines as the program reads them', () => {
  expect(['', 'a', 'a\n', 'a\nb', '\n'].map(inputSize)).toEqual([
    'Empty',
    '1 line',
    '1 line',
    '2 lines',
    '1 line',
  ])
})
