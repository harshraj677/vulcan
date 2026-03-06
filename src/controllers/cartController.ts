import { type Request, type Response } from "express";
import { Cart } from "../models/Cart.js";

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
    const { productId, model, quantity, price, thumbnail, title } = req.body;
    
    // Default price to 349 if not provided - matched with frontend hardcoded logic
    const itemPrice = price || 349;

    let cart = await Cart.findOne({ user: userId });
    
    const itemIndex = cart!.items ? cart!.items.findIndex((item) => item.productId === productId) : -1;

    if (itemIndex > -1 && cart!.items && cart!.items[itemIndex]) {
      cart!.items[itemIndex].quantity += quantity;
    } else {
      if (!cart!.items) cart!.items = [];
      cart!.items.push({
        productId,
        model,
        quantity,
        price: itemPrice,
        thumbnail,
        title: title || "Assessment/API Item",
      });
    }

    cart!.totalPrice = cart!.items ? cart!.items.reduce((total, item) => total + item.quantity * item.price, 0) : 0;
    await cart!.save();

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
