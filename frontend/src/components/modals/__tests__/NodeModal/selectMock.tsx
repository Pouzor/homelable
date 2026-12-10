// Kept apart from ./helpers: that one imports NodeModal, which imports the mocked
// Select, and an async mock factory loading it would wait on itself.
/** Shadcn Select replaced by a native <select>, for `vi.mock('@/components/ui/select', …)`. */
export function mockSelect() {
  return {
    Select: ({ value, onValueChange, children }: {
      value?: string; onValueChange?: (v: string) => void; children: React.ReactNode
    }) => (
      <select value={value} onChange={(e) => onValueChange?.(e.target.value)}>
        {children}
      </select>
    ),
    SelectTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    SelectValue: () => null,
    SelectContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    SelectGroup: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    SelectLabel: () => null,
    SelectItem: ({ value, children }: { value: string; children: React.ReactNode }) => (
      <option value={value}>{children}</option>
    ),
    SelectSeparator: () => null,
  }
}
