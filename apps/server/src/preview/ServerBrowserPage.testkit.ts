// The main-world handles for an already focused field that never blurs.
export const focusedFieldHandle = async () => {
  const lost = Promise.withResolvers<void>();
  const guard = {
    lost: lost.promise,
    ready: () => true,
    stop: () => {
      lost.resolve();
      return false;
    },
  };
  return {
    asElement: () => ({}),
    evaluateHandle: async () => ({
      evaluate: async <A>(run: (value: typeof guard) => A) => run(guard),
      [Symbol.asyncDispose]: async () => {},
    }),
    [Symbol.asyncDispose]: async () => {},
  };
};
