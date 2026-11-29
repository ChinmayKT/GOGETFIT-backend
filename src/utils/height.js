/**
 * Questionnaire height answers. The app's wheel goes from 4'0" to 8'0" one
 * inch at a time, and the answer is stored as the label shown: `5'10"`.
 *
 * Answers saved before that came from a decimal-feet wheel ("4.0" - "8.0") and
 * are still read as decimal FEET ("5.7" = 5.7 ft = 173.7 cm), which is how they
 * have always been used, so no stored height or past figure changes meaning.
 * Inches are never read as a decimal: `5'10"` is 70 in, never 5.10 ft.
 */

const CM_PER_INCH = 2.54;
const CM_PER_FOOT = 30.48;

/** Shortest and tallest wheel positions, in inches (4'0" and 8'0"). */
export const MIN_HEIGHT_INCHES = 48;
export const MAX_HEIGHT_INCHES = 96;

/** `5'10"` for 70 inches. */
export const feetInchesLabel = (totalInches) => `${Math.floor(totalInches / 12)}'${totalInches % 12}"`;

/** Every ft/in wheel value, 4'0" to 8'0", in wheel order. */
export const heightsFeetInches = () => {
  const out = [];
  for (let i = MIN_HEIGHT_INCHES; i <= MAX_HEIGHT_INCHES; i += 1) out.push(feetInchesLabel(i));
  return out;
};

/** The old decimal-feet wheel values, "4.0" to "8.0". Still accepted. */
export const heightsDecimalFeet = () => {
  const out = [];
  for (let f = 40; f <= 80; f += 1) out.push((f / 10).toFixed(1));
  return out;
};

const FEET_INCHES = /^\s*(\d+)\s*'\s*(\d+)\s*"?\s*$/;

/**
 * Centimetres (unrounded) for a stored questionnaire height answer, or null.
 *   `5'10"` -> 177.8   (feet and inches)
 *   "5.7"   -> 173.736 (an answer saved before ft/in: decimal feet)
 */
export const questionnaireHeightCm = (answer) => {
  if (answer === null || answer === undefined) return null;
  if (typeof answer === 'number') return Number.isFinite(answer) ? answer * CM_PER_FOOT : null;
  const text = String(answer);
  const m = FEET_INCHES.exec(text);
  if (m) {
    const inches = Number(m[2]);
    if (inches > 11) return null;
    return (Number(m[1]) * 12 + inches) * CM_PER_INCH;
  }
  const feet = Number.parseFloat(text);
  return Number.isFinite(feet) ? feet * CM_PER_FOOT : null;
};
