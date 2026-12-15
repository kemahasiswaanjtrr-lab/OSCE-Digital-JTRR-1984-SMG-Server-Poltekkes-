declare module 'mammoth/mammoth.browser' {
  interface MammothInput {
    arrayBuffer: ArrayBuffer;
  }
  interface MammothResult {
    value: string;
    messages: Array<{ type: string; message: string }>;
  }
  const mammoth: {
    extractRawText: (input: MammothInput) => Promise<MammothResult>;
    convertToHtml: (input: MammothInput) => Promise<MammothResult>;
  };
  export default mammoth;
}
