import { type Request, type Response } from "express";
import { Cart } from "../models/Cart.js";
import { Test } from "../models/Test.js";
import { TestAssignment } from "../models/TestAssignment.js";

export const getCart = async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?.id;
    let cart = await Cart.findOne({ user: userId });
    
    if (!cart) {
      cart = new Cart({ user: userId, items: [], totalPrice: 0 });
      await cart.save();
    }
    
    res.status(200).json({ success: true, cart });
  } catch (error) {
    console.error("Error fetching cart:", error);
    res.status(500).json({ success: false, message: "Error fetching cart" });
  }
};

export const addItemToCart = async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?.id;
    let { productId, model, quantity, price, thumbnail, title } = req.body;

    // Default price to 349 if not provided - matched with frontend hardcoded logic
    let itemPrice = price || 349;

    // Test purchases must NEVER trust client-sent price/title. Resolve them
    // from the catalog, validate the test is actually buyable, force a
    // single-unit one-time entitlement, and refuse re-buying something the
    // user already owns.
    if (model === "Test") {
      const test = await Test.findById(productId).lean();
      if (!test || test.visibility !== "public" || test.status !== "published") {
        return res.status(404).json({ success: false, message: "Test not available for purchase" });
      }

      const owned = await TestAssignment.findOne({
        testId: test._id,
        targetUserIds: userId,
        source: "purchase",
        isActive: true,
        availableUntil: { $gte: new Date() },
      }).lean();
      if (owned) {
        return res.status(409).json({ success: false, message: "You already own this test" });
      }

      itemPrice = test.isFree ? 0 : test.price;
      title = test.title;
      thumbnail = test.thumbnail ?? undefined;
      quantity = 1; // a test is a one-time, single-unit purchase
    }

    let cart = await Cart.findOne({ user: userId });
    if (!cart) cart = new Cart({ user: userId, items: [], totalPrice: 0 });

    const itemIndex = cart.items ? cart.items.findIndex((item) => item.productId === productId) : -1;

    if (itemIndex > -1 && cart.items && cart.items[itemIndex]) {
      // A test is already-in-cart → leave it at quantity 1; other products
      // accumulate as before.
      if (model !== "Test") cart.items[itemIndex].quantity += quantity;
    } else {
      if (!cart.items) cart.items = [];
      cart.items.push({
        productId,
        model,
        quantity,
        price: itemPrice,
        thumbnail,
        title: title || "Assessment/API Item",
      });
    }

    cart.totalPrice = cart.items ? cart.items.reduce((total, item) => total + item.quantity * item.price, 0) : 0;
    await cart.save();

    res.status(200).json({ success: true, message: "Item added to cart", cart });
  } catch (error) {
    console.error("Error adding item to cart:", error);
    res.status(500).json({ success: false, message: "Error adding item to cart" });
  }
};

export const updateItemQuantity = async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?.id;
    const { productId } = req.params;
    const { quantity } = req.body;

    const cart = await Cart.findOne({ user: userId });
    if (!cart) {
      return res.status(404).json({ success: false, message: "Cart not found" });
    }

    const itemIndex = cart!.items ? cart!.items.findIndex((item) => item.productId === productId) : -1;
    if (itemIndex === -1) {
      return res.status(404).json({ success: false, message: "Item not found in cart" });
    }

    if (cart!.items && cart!.items[itemIndex]) {
      cart!.items[itemIndex].quantity = quantity;
      cart!.totalPrice = cart!.items.reduce((total, item) => total + item.quantity * item.price, 0);
    }
    
    await cart!.save();
    res.status(200).json({ success: true, message: "Cart updated", cart });
  } catch (error) {
    console.error("Error updating cart:", error);
    res.status(500).json({ success: false, message: "Error updating cart" });
  }
};

export const deleteItemFromCart = async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?.id;
    const { productId } = req.params;

    const cart = await Cart.findOne({ user: userId });
    if (!cart) {
      return res.status(404).json({ success: false, message: "Cart not found" });
    }

    cart!.items = cart!.items || [];
    cart!.items = cart!.items.filter((item) => item.productId !== productId);
    cart!.totalPrice = cart!.items.reduce((total, item) => total + item.quantity * item.price, 0);

    await cart!.save();
    res.status(200).json({ success: true, message: "Item removed from cart", cart });
  } catch (error) {
    console.error("Error removing item:", error);
    res.status(500).json({ success: false, message: "Error removing item" });
  }
};

export const clearCart = async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?.id;
    const cart = await Cart.findOne({ user: userId });
    
    if (cart) {
      cart.items = [];
      cart.totalPrice = 0;
      await cart.save();
    }
    
    res.status(200).json({ success: true, message: "Cart cleared", cart });
  } catch (error) {
    console.error("Error clearing cart:", error);
    res.status(500).json({ success: false, message: "Error clearing cart" });
  }
};
