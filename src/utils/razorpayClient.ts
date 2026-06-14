import Razorpay from "razorpay";

// Lazily-constructed shared Razorpay client. Kept out of the controllers
// so both the one-time order flow and the subscription flow share one
// instance + one "is it configured?" check.
let _rzp: Razorpay | null = null;

export function razorpayConfigured(): boolean {
  return !!(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET);
}

export function getRazorpay(): Razorpay {
  if (!_rzp) {
    const key_id = process.env.RAZORPAY_KEY_ID;
    const key_secret = process.env.RAZORPAY_KEY_SECRET;
    if (!key_id || !key_secret) {
      throw new Error("Razorpay keys are not configured (RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET).");
    }
    _rzp = new Razorpay({ key_id, key_secret });
  }
  return _rzp;
}
