"use client";

import { useTransition } from "react";
import { CalendarDays } from "lucide-react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { setWorkYear } from "@/lib/work-year-actions";

// The year every list and report in the app is showing ("all" = every year).
export function WorkYearSelect({ years, value }: { years: number[]; value: number | null }) {
  const [pending, startTransition] = useTransition();
  const items = [
    { value: "all", label: "ทุกปี" },
    ...years.map((y) => ({ value: String(y), label: `ปี ${y + 543}` })),
  ];

  return (
    <Select
      value={value === null ? "all" : String(value)}
      onValueChange={(v) => {
        if (typeof v === "string") startTransition(() => setWorkYear(v));
      }}
      items={items}
    >
      <SelectTrigger className="h-8 w-36 gap-2" aria-busy={pending} title="ปีที่ทำงานอยู่">
        <CalendarDays className="h-4 w-4 text-muted-foreground" />
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {items.map((item) => (
          <SelectItem key={item.value} value={item.value}>
            {item.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
