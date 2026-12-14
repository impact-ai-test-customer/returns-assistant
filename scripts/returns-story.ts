/** The only user input allowed to leave this adapter as content. */
export const returnsQuestion =
  "What should I have ready to ask about a return? In one short plain English sentence, name only the information needed to find my order. Do not look up an order or take any action.";

// Positive vocabulary for this one question. Do not try to redact arbitrary model text or
// replace an unfamiliar answer with a scripted one. Keep accepted output byte for byte.
const words = new Set(
  (
    "a address an and associated at be can checkout confirmation could either email e-mail " +
    "find for from handy have help i identify in information is just locate look me my need " +
    "needed number of on or order original place placed please provide purchase ready return linked " +
    "share should that the to up us use used was we when with you your you'll i'll we'll"
  ).split(" "),
);

function refuse(): never {
  throw new Error("unsafe_demo_response");
}

export function returnsStory(output: unknown) {
  if (!Array.isArray(output) || output.length > 12) refuse();
  const items = output.filter((item) => item?.type !== "reasoning");
  const message = items.pop();
  if (
    message?.type !== "message" ||
    message.role !== "assistant" ||
    (message.status !== undefined && message.status !== "completed") ||
    !Array.isArray(message.content) ||
    message.content.length !== 1 ||
    message.content[0]?.type !== "output_text"
  )
    refuse();
  const answer: unknown = message.content[0].text;
  if (
    typeof answer !== "string" ||
    answer.length > 240 ||
    !/^[A-Za-z][a-zA-Z'’-]*(?:,? [a-zA-Z'’-]+)*[.!]?$/u.test(answer) ||
    !/\b(?:order|e-?mail)\b/iu.test(answer) ||
    !answer
      .toLowerCase()
      .replaceAll("’", "'")
      .split(/[, .!]+/u)
      .filter(Boolean)
      .every((word) => words.has(word))
  )
    refuse();

  // A proposal by itself does not establish a tool result. Require one unambiguous
  // provider pair. No arguments, call IDs, result contents or inferred tool timing.
  if (items.length) {
    const [call, result] = items;
    if (
      items.length !== 2 ||
      call?.type !== "function_call" ||
      call.name !== "getOrder" ||
      call.status !== "completed" ||
      typeof call.call_id !== "string" ||
      !call.call_id.trim() ||
      result?.type !== "function_call_output" ||
      result.call_id !== call.call_id ||
      (result.status !== undefined && result.status !== "completed") ||
      typeof result.output !== "string" ||
      !result.output.trim()
    )
      refuse();
  }
  return { question: returnsQuestion, answer, hasOrderResult: items.length === 2 };
}
