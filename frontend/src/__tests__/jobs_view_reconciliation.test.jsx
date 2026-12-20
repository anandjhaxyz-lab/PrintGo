import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import axios from 'axios';
import { JobsView } from '../components/admin/views/JobsView';

vi.mock('axios', () => ({ default: { post: vi.fn() } }));

describe('JobsView ambiguous PRINTING reconciliation', () => {
  beforeEach(() => vi.clearAllMocks());

  it('submits FAILED with operator reason, refreshes, and does not offer dispatch', async () => {
    axios.post.mockResolvedValue({ data: { success: true, reconciled: true } });
    const onRefresh = vi.fn();
    render(<JobsView jobs={[{
      id: 'job-1', shortId: 'f80377ed', status: 'PRINTING',
      originalName: 'Good_Morning_Team_Project_Success.pdf',
      createdAt: '2026-12-09T15:14:54.962Z', cost: 10
    }]} machines={[]} onRefresh={onRefresh} />);

    fireEvent.click(screen.getByRole('button', { name: 'Resolve' }));
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.getByLabelText('Verified outcome').value).toBe('FAILED');
    expect(screen.getByText(/does not retry or dispatch printing/i)).toBeTruthy();

    fireEvent.change(screen.getByLabelText(/Operator reason/i), {
      target: { value: 'Customer confirmed no paper physically printed.' }
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save audited outcome' }));

    await waitFor(() => expect(axios.post).toHaveBeenCalledWith(
      '/api/admin/reconcile-job',
      {
        shortId: 'f80377ed',
        outcome: 'FAILED',
        reason: 'Customer confirmed no paper physically printed.'
      }
    ));
    await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('requires explicit physical confirmation before allowing COMPLETED', () => {
    render(<JobsView jobs={[{
      id: 'job-2', shortId: 'another1', status: 'PRINTING',
      originalName: 'document.pdf', createdAt: '2026-12-09T15:14:54.962Z', cost: 10
    }]} machines={[]} onRefresh={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Resolve' }));
    fireEvent.change(screen.getByLabelText('Verified outcome'), { target: { value: 'COMPLETED' } });
    expect(screen.getByRole('button', { name: 'Save audited outcome' }).disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox'));
    expect(screen.getByRole('button', { name: 'Save audited outcome' }).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/Operator reason/i), {
      target: { value: 'Paper physically verified by operator.' }
    });
    expect(screen.getByRole('button', { name: 'Save audited outcome' }).disabled).toBe(false);
  });

  it('displays CANCELLED_AFTER_PARTIAL_PRINT status filter option and badge', () => {
    render(<JobsView jobs={[{
      id: 'job-3',
      shortId: 'part0001',
      status: 'CANCELLED_AFTER_PARTIAL_PRINT',
      originalName: 'partial.pdf',
      createdAt: '2026-12-09T15:14:54.962Z',
      cost: 10
    }]} machines={[]} onRefresh={vi.fn()} />);

    const option = screen.getByRole('option', { name: 'CANCELLED_AFTER_PARTIAL_PRINT' });
    expect(option.value).toBe('CANCELLED_AFTER_PARTIAL_PRINT');
    const matches = screen.getAllByText('CANCELLED_AFTER_PARTIAL_PRINT');
    expect(matches.length).toBe(2);
    const badge = matches.find((el) => el.tagName === 'SPAN');
    expect(badge).toBeTruthy();
    expect(badge.style.color).toBe('rgb(180, 83, 9)');
  });
});
