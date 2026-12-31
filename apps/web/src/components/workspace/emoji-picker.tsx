import { useRef, useState } from "react";
import { Emoji } from "@/components/icons/iconoir";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";

/** Offers named emojis alongside a field that also accepts typed or pasted emoji. */
export function EmojiPicker({
  emojis,
  onPick,
  label = "Pick an emoji",
  disabled,
}: {
  /** The emojis to offer, each with the name its button says. */
  emojis: ReadonlyArray<readonly [emoji: string, name: string]>;
  /** Takes the emoji picked, as the field beside this keeps it. */
  onPick: (emoji: string) => void;
  label?: string;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const picked = useRef(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        type="button"
        aria-label={label}
        aria-expanded={open}
        aria-haspopup="listbox"
        disabled={disabled}
        className={cn(
          "flex size-9 shrink-0 touch:size-11 items-center justify-center rounded-[9px] border border-border bg-background text-muted-foreground hover:bg-hover hover:text-foreground aria-expanded:bg-hover aria-expanded:text-foreground",
          disabled && "opacity-50",
        )}
      >
        <Emoji className="size-4" />
      </PopoverTrigger>
      <PopoverContent
        role="listbox"
        aria-label={label}
        side="top"
        align="end"
        collisionPadding={8}
        onCloseAutoFocus={(event) => {
          // A selection already moved focus to the emoji field.
          if (picked.current) event.preventDefault();
          picked.current = false;
        }}
        className="grid max-h-[var(--radix-popover-content-available-height)] w-[17.5rem] max-w-[calc(100vw-1rem)] grid-cols-8 gap-[2px] overflow-y-auto rounded-[10px] bg-surface p-2 shadow-lg touch:grid-cols-5"
      >
        {emojis.map(([emoji, name]) => (
          <button
            key={name}
            type="button"
            role="option"
            aria-label={name}
            aria-selected={false}
            title={name}
            className="rounded-md p-1 text-xl leading-none hover:bg-hover touch:min-h-11"
            onClick={() => {
              picked.current = true;
              onPick(emoji);
              setOpen(false);
            }}
          >
            {emoji}
          </button>
        ))}
      </PopoverContent>
    </Popover>
  );
}
