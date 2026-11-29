import { useId, useRef, useState, type ChangeEvent, type CompositionEvent, type SyntheticEvent } from 'react';
import { DS_TEXT_MAX_CODE_POINTS, fitsDsTextLength } from '../design-system/text-length';

type TextControl = HTMLInputElement | HTMLTextAreaElement;

export function useDsTextInput(value: string, update: (value: string) => void) {
  const [composition, setComposition] = useState<string | null>(null);
  const [rejectedAt, setRejectedAt] = useState<string | null>(null);
  const composing = useRef(false);
  const selection = useRef<{ start: number | null; end: number | null; direction: TextControl['selectionDirection'] } | null>(null);
  const messageId = useId();
  const rejected = rejectedAt === value;

  function rememberSelection(event: SyntheticEvent<TextControl>) {
    const field = event.currentTarget;
    if (!composing.current) {
      selection.current = { start: field.selectionStart, end: field.selectionEnd, direction: field.selectionDirection };
    }
  }

  function accept(field: TextControl) {
    if (fitsDsTextLength(field.value)) {
      setRejectedAt(null);
      if (field.value !== value) update(field.value);
      return;
    }
    // Reject the complete edit rather than clipping the paste or the composed text.
    field.value = value;
    const previous = selection.current;
    if (previous?.start != null && previous.end != null) {
      field.setSelectionRange(previous.start, previous.end, previous.direction ?? 'none');
    }
    setRejectedAt(value);
  }

  return {
    messageId,
    message: rejected ? `Изменение не внесено. Максимум — ${DS_TEXT_MAX_CODE_POINTS} символов Unicode.` : undefined,
    field: {
      value: composition ?? value,
      'aria-invalid': rejected || undefined,
      onKeyDown: rememberSelection,
      onBeforeInput: rememberSelection,
      onPaste: rememberSelection,
      onCompositionStart(event: CompositionEvent<TextControl>) {
        rememberSelection(event);
        composing.current = true;
        setComposition(event.currentTarget.value);
      },
      onChange(event: ChangeEvent<TextControl>) {
        if (composing.current) setComposition(event.currentTarget.value);
        else accept(event.currentTarget);
      },
      onCompositionEnd(event: CompositionEvent<TextControl>) {
        composing.current = false;
        setComposition(null);
        accept(event.currentTarget);
      },
    },
  };
}
