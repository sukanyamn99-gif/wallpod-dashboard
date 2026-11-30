"use client";

import { useState } from "react";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";

// A text box that offers earlier / standard values in a list under it while you
// type, narrowing to what matches — instead of a wall of buttons that is always
// on screen. Anything typed is accepted, the list is only a shortcut.
export function SuggestInput({
  id,
  name,
  defaultValue = "",
  placeholder,
  suggestions,
  multiline = false,
  required,
  limit = 8,
  className,
}: {
  id: string;
  name: string;
  defaultValue?: string;
  placeholder?: string;
  // Most relevant first (e.g. what was typed before, then fixed ones).
  suggestions: string[];
  multiline?: boolean;
  required?: boolean;
  // How many are listed at once; the rest are reached by typing.
  limit?: number;
  className?: string;
}) {
  const [value, setValue] = useState(defaultValue);
  const [open, setOpen] = useState(false);

  const query = value.trim().toLowerCase();
  const matches = Array.from(new Set(suggestions)).filter(
    (s) => s.toLowerCase() !== query && (query === "" || s.toLowerCase().includes(query)),
  );

  const fieldProps = {
    id,
    name,
    value,
    placeholder,
    required,
    autoComplete: "off",
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      setValue(e.currentTarget.value);
      setOpen(true);
    },
    onFocus: () => setOpen(true),
    onBlur: () => setOpen(false),
  };

  return (
    <div className={cn("relative", className)}>
      {multiline ? <Textarea {...fieldProps} /> : <Input {...fieldProps} />}
      {open && matches.length > 0 && (
        // onMouseDown keeps the box focused, so the click lands before the list closes.
        <ul
          className="absolute z-20 mt-1 max-h-60 w-full overflow-y-auto rounded-md border bg-popover p-1 text-sm shadow-md"
          onMouseDown={(e) => e.preventDefault()}
        >
          {matches.slice(0, limit).map((suggestion) => (
            <li key={suggestion}>
              <button
                type="button"
                onClick={() => {
                  setValue(suggestion);
                  setOpen(false);
                }}
                className="w-full rounded px-2 py-1.5 text-left hover:bg-accent hover:text-accent-foreground"
              >
                {suggestion}
              </button>
            </li>
          ))}
          {matches.length > limit && (
            <li className="px-2 py-1 text-xs text-muted-foreground">
              พิมพ์เพิ่มเพื่อค้นหา — ยังมีอีก {matches.length - limit} รายการ
            </li>
          )}
        </ul>
      )}
    </div>
  );
}
