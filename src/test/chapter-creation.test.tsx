import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import AdminBooks from "@/pages/admin/AdminBooks";

const mocks = vi.hoisted(() => ({ insert: vi.fn(), update: vi.fn(), toast: vi.fn() }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock("@/components/RichTextEditor", () => ({ default: () => null }));
vi.mock("@/components/admin/BulkBookUpload", () => ({ default: () => null }));
vi.mock("@/components/admin/UploadCsvButton", () => ({ default: () => null }));
vi.mock("@/components/admin/SourcesPermissionsCard", () => ({ default: () => null }));
vi.mock("@/components/admin/OriginalityPanel", () => ({ default: () => null }));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: (table: string) => ({
      select: () => {
        const result = { data: table === "books"
          ? [{ id: "book-1", title: "Test book", slug: "test-book", is_free: true }]
          : [{ id: "chapter-1", title: "Existing chapter", chapter_number: 1, is_preview: true, approval_status: "approved" }] };
        const query = { eq: () => query, order: () => Promise.resolve(result) };
        return query;
      },
      insert: mocks.insert,
      update: (payload: unknown) => ({ eq: (key: string, id: string) => mocks.update(payload, key, id) }),
    }),
    rpc: async () => ({ data: [{ content: "Existing content" }], error: null }),
  },
}));

afterEach(() => { cleanup(); vi.clearAllMocks(); });

async function openChapters() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(<MemoryRouter><QueryClientProvider client={client}><AdminBooks /></QueryClientProvider></MemoryRouter>);
  fireEvent.click(await screen.findByRole("button", { name: "Test book" }));
  await screen.findByText("Existing chapter", { exact: true });
}

describe("chapter approval on save", () => {
  it("creates a draft so a book manager does not request admin-only approval", async () => {
    // Simulate the approval trigger: an omitted status defaults to approved and is rejected.
    mocks.insert.mockImplementation(async (payload) => ({ error: payload.approval_status === "draft"
      ? null : { message: "Only an admin can approve content" } }));
    await openChapters();
    fireEvent.click(screen.getByRole("button", { name: "Add Chapter" }));
    fireEvent.change(screen.getByPlaceholderText("Chapter title"), { target: { value: "New chapter" } });
    fireEvent.click(screen.getByRole("button", { name: "Add Chapter" }));
    await waitFor(() => expect(mocks.insert).toHaveBeenCalledWith(expect.objectContaining({
      title: "New chapter", slug: "new-chapter", book_id: "book-1", approval_status: "draft",
    })));
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith({ title: "Chapter created" }));
  });

  it("does not overwrite an existing chapter's approval status when editing", async () => {
    mocks.update.mockResolvedValue({ error: null });
    await openChapters();
    const row = screen.getByText("Existing chapter", { exact: true }).closest("tr")!;
    // The existing edit control is icon-only; the first button in this single row is Edit.
    fireEvent.click(row.querySelector("button")!);
    fireEvent.change(await screen.findByPlaceholderText("Chapter title"), { target: { value: "Edited chapter" } });
    fireEvent.click(screen.getByRole("button", { name: "Update Chapter" }));
    await waitFor(() => expect(mocks.update).toHaveBeenCalled());
    expect(mocks.update.mock.calls[0][0]).not.toHaveProperty("approval_status");
    expect(mocks.update.mock.calls[0][0]).toMatchObject({ title: "Edited chapter", book_id: "book-1" });
  });
});