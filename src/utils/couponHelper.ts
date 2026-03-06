import mongoose from "mongoose";

interface ApplicableItem {
  productId: string;
  price: number;
  quantity: number;
}

export const checkCouponValidityAndCalculateDiscount = (
  coupon: any,
  userId: string,
  items: ApplicableItem[],
  subtotal: number
): number => {
  // 1. Check total usage limit
  if (coupon.usageLimit !== null && coupon.usageCount >= coupon.usageLimit) {
    throw new Error("This coupon has reached its maximum usage limit.");
  }

  // 2. Check per-user limit
  const userUsage = coupon.usedBy?.find(
    (u: any) => u.user.toString() === userId.toString()
  );
  if (userUsage && userUsage.count >= coupon.usageLimitPerUser) {
    throw new Error(
      `You have already used this coupon the maximum allowed times (${coupon.usageLimitPerUser}).`
    );
  }

  // 3. Filter applicable products
  let applicableItems = items;
  if (coupon.applicableProducts && coupon.applicableProducts.length > 0) {
    const applicableIds = coupon.applicableProducts.map((id: any) =>
      id.toString()
    );
    applicableItems = items.filter((item) =>
      applicableIds.includes(item.productId.toString())
    );
  }

  if (coupon.applicableProducts && coupon.applicableProducts.length > 0) {
    if (applicableItems.length === 0) {
      throw new Error("This coupon does not apply to any products in your cart.");
    }
  }

  // Calculate applicable subtotal
  let applicableSubtotal = 0;

  // If there are items, compute subtotal from items considering maxProductsPerOrder limit
  if (applicableItems.length > 0) {
    // First, expand items based on quantity to sort them individually
    let expandedItems: { price: number; productId: string }[] = [];
    for (const item of applicableItems) {
      for (let i = 0; i < item.quantity; i++) {
        expandedItems.push({
          price: item.price,
          productId: item.productId.toString(),
        });
      }
    }

    // Sort by price descending (maximize discount for user)
    expandedItems.sort((a, b) => b.price - a.price);

    // Apply maxProductsPerOrder limit if exists
    if (
      coupon.maxProductsPerOrder !== null &&
      expandedItems.length > coupon.maxProductsPerOrder
    ) {
      expandedItems = expandedItems.slice(0, coupon.maxProductsPerOrder);
    }

    applicableSubtotal = expandedItems.reduce(
      (sum, item) => sum + item.price,
      0
    );
  } else {
    // If no specific items are provided (e.g. direct license purchase outside cart), 
    // the whole subtotal is applicable for universal coupons
    applicableSubtotal = subtotal;
  }

  // 5. Check global minimum order value against FULL subtotal
  if (subtotal < coupon.minOrderValue) {
    throw new Error(
      `Minimum order value of ₹${coupon.minOrderValue} required for this coupon.`
    );
  }

  // 6. Calculate discount exclusively on applicable items
  let discountAmount = 0;
  if (coupon.discountType === "percentage") {
    discountAmount = applicableSubtotal * (coupon.discountValue / 100);
  } else {
    // Fixed discount applies to the total applicable sum, but cannot exceed it
    discountAmount = Math.min(coupon.discountValue, applicableSubtotal);
  }

  // Safety net: discount can never exceed overall order subtotal
  if (discountAmount > subtotal) {
    discountAmount = subtotal;
  }

  return Math.round(discountAmount);
};
