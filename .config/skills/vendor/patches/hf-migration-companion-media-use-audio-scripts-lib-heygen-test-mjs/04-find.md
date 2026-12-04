    "out of HyperFrames credits (this step needs more); nothing was charged. Run `npx hyperframes billing add-credits --skill media-use`: it opens the page and waits",
  );
  assert.equal(
    heygenMessage({
      status: 402,
      body: JSON.stringify({
        error: { code: "hf_usage_exhausted", needed_credits: 120, balance: 7 },
      }),
    }),
    "out of HyperFrames credits (this step needs 120 in total, balance 7); nothing was charged. Run `npx hyperframes billing add-credits --needed 120 --skill media-use`: it opens the page and waits",
