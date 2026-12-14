import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import axios from 'axios';
import { JobsView } from '../components/admin/views/JobsView';

vi.mock('axios', () => ({ default: { post: vi.fn() } }));

describe('JobsView partial print reconciliation', () => {
  beforeEach(() => vi.clearAllMocks());

  it('submits partial cancellation with unknown pages and no physical-completion flag', async () => {
    axios.post.mockResolvedValue({ data: { success: true, reconciled: true } });
    render(<JobsView jobs={[{
      id: 'partial-1', shortId: 'partial1', status: 'PRINTING',
      originalName: 'long-document.pdf', createdAt: '2026-12-14T10:00:00.000Z', cost: 10
    }]} machines={[]} onRefresh={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Resolve' }));
    fireEvent.change(screen.getByLabelText('Verified outcome'), {
      target: { value: 'CANCELLED_AFTER_PARTIAL_PRINT' }
    });
    expect(screen.getByRole('note')).toHaveTextContent(/count will be recorded as UNKNOWN/i);
    fireEvent.change(screen.getByLabelText(/Operator reason/i), {
      target: { value: 'Operator cancelled after some pages printed; exact count unknown.' }
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save audited outcome' }));

    await waitFor(() => expect(axios.post).toHaveBeenCalledWith(
      '/api/admin/reconcile-job',
      expect.objectContaining({
        shortId: 'partial1',
        outcome: 'CANCELLED_AFTER_PARTIAL_PRINT',
        pagesPrinted: null,
        pagesPrintedUnknown: true
      })
    ));
    expect(axios.post.mock.calls[0][1].physicalConfirmation).toBeUndefined();
  });
});
