export class ProtocolError extends Error {
  constructor(message, code = -32602) {
    super(message);
    this.code = code;
  }
}

export async function* records(input) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let fragments = [];
  let size = 0;
  for await (const chunk of input) {
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf(10, start);
      const part = chunk.subarray(start, end < 0 ? chunk.length : end);
      size += part.length;
      if (size > 1024 * 1024) throw new ProtocolError('Record too large');
      fragments.push(part);
      if (end < 0) break;
      const line = decoder.decode(Buffer.concat(fragments, size));
      fragments = [];
      size = 0;
      start = end + 1;
      yield JSON.parse(line);
    }
  }
  if (size) throw new ProtocolError('Incomplete JSON record');
}
