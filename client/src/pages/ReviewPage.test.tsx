import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/client.ts';
import type { Flashcard, FlashcardRating } from '../api/flashcards.ts';
import { ThemeProvider } from '../theme/ThemeProvider.tsx';
import { ReviewPage } from './ReviewPage.tsx';

function card(id: string, version = 4): Flashcard {
  return {
    id,
    front: `Front ${id}`,
    back: `Back ${id}`,
    reviewCount: 1,
    repetitions: 1,
    intervalDays: 1,
    easeFactor: 2.5,
    dueAt: '2026-01-01T00:00:00.000Z',
    version,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function success(data: unknown): Response {
  return new Response(JSON.stringify({ success: true, message: 'ok', data }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function renderPage() {
  return render(
    <MemoryRouter>
      <ThemeProvider><ReviewPage /></ThemeProvider>
    </MemoryRouter>,
  );
}

describe('ReviewPage', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each<FlashcardRating>(['again', 'hard', 'good', 'easy'])(
    'reveals the answer and submits %s with the current version only',
    async (rating) => {
      const user = userEvent.setup();
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(success({ cards: [card('card-1')] }))
        .mockResolvedValueOnce(success({ card: card('card-1', 5) }));
      vi.stubGlobal('fetch', fetchMock);
      renderPage();

      expect(await screen.findByText('Front card-1')).toBeInTheDocument();
      expect(screen.queryByText('Back card-1')).not.toBeInTheDocument();
      const reveal = screen.getByRole('button', { name: 'Reveal answer' });
      reveal.focus();
      await user.keyboard('{Enter}');
      expect(screen.getByText('Back card-1')).toBeInTheDocument();
      expect(screen.getByRole('heading', { name: 'Back' })).toHaveFocus();
      expect(screen.getByRole('status')).toHaveTextContent('Answer revealed');

      await user.click(screen.getByRole('button', { name: new RegExp(`^${rating[0]?.toUpperCase()}${rating.slice(1)}$`) }));
      expect(await screen.findByRole('heading', { name: 'You’re all caught up' })).toHaveFocus();
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

      expect(fetchMock.mock.calls[1]?.[0]).toBe('/api/flashcards/card-1/review');
      const request = fetchMock.mock.calls[1]?.[1] as RequestInit;
      expect(request.method).toBe('POST');
      expect(JSON.parse(request.body as string)).toEqual({ rating, version: 4 });
      expect(JSON.parse(request.body as string)).not.toHaveProperty('reviewedAt');
      expect(JSON.parse(request.body as string)).not.toHaveProperty('dueAt');
    },
  );

  it('advances in order and announces/focuses the next card', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(success({ cards: [card('one'), card('two')] }))
      .mockResolvedValueOnce(success({ card: card('one', 5) }));
    vi.stubGlobal('fetch', fetchMock);
    renderPage();

    expect(await screen.findByText('Front one')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Reveal answer' }));
    await user.click(screen.getByRole('button', { name: 'Good' }));

    expect(await screen.findByText('Front two')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Flashcard 2' })).toHaveFocus();
    expect(screen.getByRole('status')).toHaveTextContent('Card 2 of 2');
  });

  it('loads another due batch when the 100-card server limit is reached', async () => {
    const firstBatch = Array.from({ length: 100 }, (_, index) => card(`batch-${index}`));
    const fetchMock = vi.fn().mockResolvedValueOnce(success({ cards: firstBatch }));
    for (const dueCard of firstBatch) {
      fetchMock.mockResolvedValueOnce(success({ card: card(dueCard.id, dueCard.version + 1) }));
    }
    fetchMock.mockResolvedValueOnce(success({ cards: [card('next-batch')] }));
    vi.stubGlobal('fetch', fetchMock);
    renderPage();

    for (let index = 0; index < firstBatch.length; index += 1) {
      await screen.findByText(`Front batch-${index}`);
      fireEvent.click(screen.getByRole('button', { name: 'Reveal answer' }));
      fireEvent.click(screen.getByRole('button', { name: 'Good' }));
    }

    expect(await screen.findByText('Front next-batch')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(102);
    expect(fetchMock.mock.calls[101]?.[0]).toBe('/api/flashcards/due?limit=100');
  }, 15_000);

  it('prevents duplicate ratings while a review request is in flight', async () => {
    const user = userEvent.setup();
    let resolveReview!: (response: Response) => void;
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(success({ cards: [card('card-1')] }))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveReview = resolve; }));
    vi.stubGlobal('fetch', fetchMock);
    renderPage();

    await screen.findByText('Front card-1');
    await user.click(screen.getByRole('button', { name: 'Reveal answer' }));
    const good = screen.getByRole('button', { name: 'Good' });
    await user.click(good);
    fireEvent.click(good);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    resolveReview(success({ card: card('card-1', 5) }));
    await screen.findByText('You’re all caught up');
  });

  it('offers refresh after a stale-version conflict', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(success({ cards: [card('card-1', 4)] }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: false,
        message: 'Flashcard has changed; refresh before reviewing',
        error: { code: 'FLASHCARD_VERSION_CONFLICT', details: [] },
      }), { status: 409, headers: { 'Content-Type': 'application/json' } }))
      .mockResolvedValueOnce(success({ cards: [card('card-1', 5)] }));
    vi.stubGlobal('fetch', fetchMock);
    renderPage();

    await screen.findByText('Front card-1');
    await user.click(screen.getByRole('button', { name: 'Reveal answer' }));
    await user.click(screen.getByRole('button', { name: 'Again' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('changed in another session');
    const refresh = screen.getByRole('button', { name: 'Refresh due cards' });
    expect(refresh).toHaveFocus();
    await user.click(refresh);
    expect(await screen.findByRole('status')).toHaveTextContent('Card 1 of 1');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('keeps stale cards blocked when refreshing after a conflict fails', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(success({ cards: [card('card-1')] }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: false,
        message: 'Flashcard has changed; refresh before reviewing',
        error: { code: 'FLASHCARD_VERSION_CONFLICT', details: [] },
      }), { status: 409, headers: { 'Content-Type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: false,
        message: 'Unable to load due cards',
        error: { code: 'LOAD_FAILED', details: [] },
      }), { status: 500, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    renderPage();

    await screen.findByText('Front card-1');
    await user.click(screen.getByRole('button', { name: 'Reveal answer' }));
    await user.click(screen.getByRole('button', { name: 'Again' }));
    await screen.findByRole('button', { name: 'Refresh due cards' });
    await user.click(screen.getByRole('button', { name: 'Refresh due cards' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Unable to load due cards');
    expect(screen.getByRole('button', { name: 'Refresh due cards' })).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Again' })).toBeDisabled();
  });

  it('shows an empty state when there are no cards due', async () => {
    const fetchMock = vi.fn().mockResolvedValue(success({ cards: [] }));
    vi.stubGlobal('fetch', fetchMock);
    renderPage();

    expect(await screen.findByText('You’re all caught up')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reveal answer' })).not.toBeInTheDocument();
  });

  it('allows retrying a failed due-card request', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new ApiError('Network unavailable', 0))
      .mockResolvedValueOnce(success({ cards: [card('card-1')] }));
    vi.stubGlobal('fetch', fetchMock);
    renderPage();

    expect(await screen.findByRole('alert')).toHaveTextContent('Network unavailable');
    await user.click(screen.getByRole('button', { name: 'Retry loading due cards' }));
    expect(await screen.findByText('Front card-1')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
