"use client";

import * as React from "react";
import { Search, X } from "lucide-react";

import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@/components/ui/input-group";

interface SearchInputProps
  extends Omit<React.ComponentProps<typeof InputGroupInput>, "value" | "onChange"> {
  value: string;
  onValueChange: (value: string) => void;
  /** Classes for the group wrapper; `className` styles the input itself. */
  groupClassName?: string;
}

/**
 * A search field with the magnifier leading and a clear button trailing once
 * there is text. The clear button sits in an `inline-end` addon so its icon
 * centre mirrors the magnifier's: `pl-3` + half of `size-4` on the left,
 * `pr-3 -mr-1` + half of the `icon-xs` button on the right. Escape also
 * clears, and focus returns to the input either way.
 */
export function SearchInput({
  value,
  onValueChange,
  groupClassName,
  onKeyDown,
  placeholder = "Search",
  ...props
}: SearchInputProps) {
  const inputRef = React.useRef<HTMLInputElement>(null);

  function clear() {
    onValueChange("");
    inputRef.current?.focus();
  }

  return (
    <InputGroup className={groupClassName}>
      <InputGroupAddon>
        <Search className="text-muted-foreground" />
      </InputGroupAddon>
      <InputGroupInput
        ref={inputRef}
        value={value}
        onChange={(e) => onValueChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape" && value) {
            e.preventDefault();
            e.stopPropagation();
            clear();
          }
          onKeyDown?.(e);
        }}
        placeholder={placeholder}
        {...props}
      />
      {value && (
        <InputGroupAddon align="inline-end">
          <InputGroupButton
            size="icon-xs"
            aria-label="Clear search"
            onClick={clear}
            className="text-muted-foreground hover:text-foreground"
          >
            <X />
          </InputGroupButton>
        </InputGroupAddon>
      )}
    </InputGroup>
  );
}
