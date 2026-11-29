export const DS_TEXT_MAX_CODE_POINTS = 2000;

export function fitsDsTextLength(value: string) {
  if (value.length <= DS_TEXT_MAX_CODE_POINTS) return true;
  let count = 0;
  for (const _ of value) {
    if (++count > DS_TEXT_MAX_CODE_POINTS) return false;
  }
  return true;
}
