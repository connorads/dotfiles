  if (code === "hf_subscription_required")
    return purchaseClosed
      ? "this is a HyperFrames Pro feature, and a plan can't be purchased right now; nothing was charged. Next: tell the person a plan can't be purchased right now, and give no link"
      : "this is a HyperFrames Pro feature; nothing was charged. Run `npx hyperframes billing subscribe --skill media-use`: it opens the page and waits";
  if (code === "hf_usage_exhausted") {
    const needs = needed ? `${needed} in total` : "more";
    const balance = err.balance === undefined ? "" : `, balance ${String(err.balance)}`;
    return purchaseClosed
      ? `out of HyperFrames credits (this step needs ${needs}${balance}), and credits can't be purchased right now; nothing was charged. Next: tell the person credits can't be purchased right now, and give no link`
      : `out of HyperFrames credits (this step needs ${needs}${balance}); nothing was charged. Run \`npx hyperframes billing add-credits${needed ? ` --needed ${needed}` : ""} --skill media-use\`: it opens the page and waits`;
  }
  if (code === "api_key_required")
    return "this HeyGen feature needs a HeyGen API key and is not available with a HyperFrames sign-in yet; nothing was charged. Next: continue without this step, or, only if the person chooses to pay with their own HeyGen API key: npx hyperframes auth logout, then npx hyperframes auth login --api-key, and run the same command again";
