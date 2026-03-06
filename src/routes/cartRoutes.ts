import express from "express";
import {
  getCart,
  addItemToCart,
  updateItemQuantity,
  deleteItemFromCart,
  clearCart,
} from "../controllers/cartController.js";
import { protect } from "../middlewares/authMiddleware.js";

const router = express.Router();

router.use(protect);

router.get("/", getCart);
router.post("/", addItemToCart);
router.put("/:productId", updateItemQuantity);
router.delete("/item/:productId", deleteItemFromCart);
router.delete("/", clearCart);

export default router;
