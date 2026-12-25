import { WorkflowGraphSchema } from '@acp/core';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { PatternsDialog } from '../../src/features/workflow/patterns/PatternsDialog';

function open(over: { dirty?: boolean } = {}) {
  const onApply = vi.fn();
  const writeText = vi.fn((_text: string) => Promise.resolve());
  render(
    <PatternsDialog
      dirty={over.dirty ?? false}
      projectMode="auto-edits"
      onApply={onApply}
      onClose={() => undefined}
      writeText={writeText}
    />,
  );
  return { onApply, writeText };
}

describe('PatternsDialog', () => {
  it('lists the seven patterns and marks the ones ACP cannot run as guidance only', () => {
    open();
    for (let n = 1; n <= 7; n++) expect(screen.getByTestId(`pattern-${n}`)).toBeTruthy();
    fireEvent.click(screen.getByTestId('pattern-3'));
    expect(screen.queryByTestId('pattern-use')).toBeNull();
    expect(screen.getByTestId('pattern-guidance')).toBeTruthy();
  });

  it('applies a runnable pattern as a custom graph when nothing is unsaved', () => {
    const { onApply } = open();
    fireEvent.click(screen.getByTestId('pattern-5'));
    fireEvent.click(screen.getByTestId('pattern-use'));
    expect(onApply).toHaveBeenCalledOnce();
    expect(onApply.mock.calls[0]?.[0]).toMatchObject({ version: 2, template: 'custom' });
  });

  it('applies Verbatim with a direct reviewer-to-helper rework route', () => {
    const { onApply } = open();
    fireEvent.click(screen.getByTestId('pattern-6'));
    fireEvent.click(screen.getByTestId('pattern-use'));
    const graph = WorkflowGraphSchema.parse(onApply.mock.calls[0]?.[0]);
    expect(graph.template).toBe('custom');
    expect(graph.edges).toContainEqual(
      expect.objectContaining({ type: 'rework', from: 'review', to: 'helpers' }),
    );
  });

  it('asks before replacing unsaved changes', () => {
    const { onApply } = open({ dirty: true });
    fireEvent.click(screen.getByTestId('pattern-use'));
    expect(onApply).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Replace' }));
    expect(onApply).toHaveBeenCalledOnce();
  });

  it('copies the prompt of any pattern, runnable or not', async () => {
    const { writeText } = open();
    fireEvent.click(screen.getByTestId('pattern-6'));
    fireEvent.click(screen.getByTestId('pattern-copy'));
    await waitFor(() => expect(writeText).toHaveBeenCalledOnce());
    expect(String(writeText.mock.calls[0]?.[0])).toContain('word for word');
  });
});
