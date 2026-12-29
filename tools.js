const fs = require('fs');
const path = require('path');
const ORDERS_PATH = path.join(__dirname, 'data/orders.json');

function loadOrders() {
  return JSON.parse(fs.readFileSync(ORDERS_PATH, 'utf-8'));
}
function saveOrders(orders) {
  fs.writeFileSync(ORDERS_PATH, JSON.stringify(orders, null, 2));
}

function normalizeOrderId(id) {
  if (!id) return '';
  const cleaned = String(id).toUpperCase().replace(/[^A-Z0-9]/g, '');
  const m = cleaned.match(/^ORD(\d+)$/);
  if (m) return `ORD-${m[1]}`;
  return String(id).toUpperCase().trim();
}

function get_order_details(order_id, phone_last_4) {
  if (!order_id || !phone_last_4) {
    return { success: false, error: 'MISSING_INPUT', message: 'Need order ID and last 4 digits of phone.' };
  }
  const normalized = normalizeOrderId(order_id);
  console.log('🔍 get_order_details:', { order_id, phone_last_4, normalized });
  const orders = loadOrders();
  const order = orders.find(o => o.order_id.toUpperCase() === normalized);

  if (!order) {
    return { success: false, error: 'ORDER_NOT_FOUND', message: `No order found with ID ${order_id}. Valid: ORD-101 to ORD-140.` };
  }
  if (order.phone_last_4 !== String(phone_last_4)) {
    return { success: false, error: 'PHONE_MISMATCH', message: 'Phone digits do not match our records.' };
  }
  return {
    success: true,
    order: {
      order_id: order.order_id, customer: order.customer, item: order.item,
      value: order.value, payment: order.payment, status: order.status, notes: order.notes
    }
  };
}

function cancel_order(order_id) {
  if (!order_id) return { success: false, error: 'MISSING_INPUT', message: 'Order ID required.' };
  const normalized = normalizeOrderId(order_id);
  const orders = loadOrders();
  const idx = orders.findIndex(o => o.order_id.toUpperCase() === normalized);
  if (idx === -1) return { success: false, error: 'ORDER_NOT_FOUND', message: `Order ${order_id} not found.` };
  if (orders[idx].status !== 'Processing') {
    return { success: false, error: 'CANNOT_CANCEL', message: `Order is ${orders[idx].status}. Only Processing orders can be cancelled.` };
  }
  orders[idx].status = 'Cancelled';
  saveOrders(orders);
  return { success: true, message: `Order ${orders[idx].order_id} cancelled successfully.`, order: orders[idx] };
}

function transfer_to_human(customer_name, order_id, reason, summary) {
  return {
    success: true,
    handoff: {
      customer_name: customer_name || 'Unknown',
      order_id: order_id || 'N/A',
      reason: reason || 'Customer requested human',
      summary: summary || '',
      timestamp: new Date().toISOString()
    }
  };
}

module.exports = { get_order_details, cancel_order, transfer_to_human, loadOrders, saveOrders };