import dotenv from "dotenv";
dotenv.config();

const ZOHO_CLIENT_ID = process.env.ZOHO_CLIENT_ID || "";
const ZOHO_CLIENT_SECRET = process.env.ZOHO_CLIENT_SECRET || "";
const ZOHO_REFRESH_TOKEN = process.env.ZOHO_REFRESH_TOKEN || "";
const ZOHO_ORG_ID = process.env.ZOHO_ORG_ID || "";

// Cache the access token so we don't fetch it every time
let currentAccessToken: string | null = null;
let tokenExpiryTime: number = 0;

/**
 * Gets a valid Zoho access token using the refresh token
 */
export const getZohoAccessToken = async (): Promise<string> => {
  // Return cached token if valid (give a 5-minute buffer)
  if (currentAccessToken && Date.now() < tokenExpiryTime - 300000) {
    return currentAccessToken;
  }

  try {
    const url = `https://accounts.zoho.in/oauth/v2/token?refresh_token=${ZOHO_REFRESH_TOKEN}&client_id=${ZOHO_CLIENT_ID}&client_secret=${ZOHO_CLIENT_SECRET}&grant_type=refresh_token`;
    const response = await fetch(url, { method: "POST" });
    const data = await response.json();

    if (data.error) {
      throw new Error(`Zoho Auth Error: ${data.error}`);
    }

    currentAccessToken = data.access_token;
    tokenExpiryTime = Date.now() + data.expires_in * 1000;
    
    return currentAccessToken as string;
  } catch (error) {
    console.error("Failed to get Zoho Access Token:", error);
    throw error;
  }
};

/**
 * Finds a customer by email, or creates one if they don't exist
 */
export const getOrCreateZohoContact = async (name: string, email: string): Promise<string> => {
  const token = await getZohoAccessToken();
  
  // 1. Search for existing contact
  const searchUrl = `https://www.zohoapis.in/invoice/v3/contacts?organization_id=${ZOHO_ORG_ID}&email=${encodeURIComponent(email)}`;
  const searchRes = await fetch(searchUrl, {
    headers: { "Authorization": `Zoho-oauthtoken ${token}` }
  });
  const searchData = await searchRes.json();

  if (searchData.contacts && searchData.contacts.length > 0) {
    return searchData.contacts[0].contact_id;
  }

  // 2. Create new contact
  const createUrl = `https://www.zohoapis.in/invoice/v3/contacts?organization_id=${ZOHO_ORG_ID}`;
  const createRes = await fetch(createUrl, {
    method: "POST",
    headers: {
      "Authorization": `Zoho-oauthtoken ${token}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      contact_name: `${name} (${email})`, // Unique name to avoid conflicts
      contact_type: "customer",
      customer_sub_type: "individual",
      contact_persons: [{
        first_name: name.split(' ')[0] || "User",
        last_name: name.split(' ').slice(1).join(' ') || "",
        email: email
      }]
    })
  });
  const createData = await createRes.json();
  
  if (createData.code !== 0) {
    throw new Error(`Failed to create Zoho contact: ${createData.message}`);
  }

  return createData.contact.contact_id;
};

/**
 * Creates an invoice in Zoho Invoice and emails it directly to the customer
 */
export const createAndEmailZohoInvoice = async (
  customerId: string,
  customerEmail: string,
  amount: number,
  credits: number,
  pricePerCredit: number,
  transactionId: string
): Promise<void> => {
  const token = await getZohoAccessToken();

  // 1. Create Invoice
  const invoiceUrl = `https://www.zohoapis.in/invoice/v3/invoices?organization_id=${ZOHO_ORG_ID}`;
  
  // The GST18 Tax ID configured in Vulcan's Zoho account
  const GST18_TAX_ID = "3783693000000032214"; 

  const invoiceRes = await fetch(invoiceUrl, {
    method: "POST",
    headers: {
      "Authorization": `Zoho-oauthtoken ${token}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      customer_id: customerId,
      date: new Date().toISOString().split('T')[0],
      line_items: [{
        name: "Vulcan Prep 360 - Interview License",
        description: `Transaction ID: ${transactionId}`,
        rate: pricePerCredit,
        quantity: credits,
        tax_id: GST18_TAX_ID
      }]
    })
  });
  
  const invoiceData = await invoiceRes.json();
  
  if (invoiceData.code !== 0) {
    throw new Error(`Failed to create Zoho invoice: ${invoiceData.message}`);
  }

  const invoiceId = invoiceData.invoice.invoice_id;

  // 2. Trigger Zoho to email the invoice directly
  const emailUrl = `https://www.zohoapis.in/invoice/v3/invoices/${invoiceId}/email?organization_id=${ZOHO_ORG_ID}`;
  const emailRes = await fetch(emailUrl, {
    method: "POST",
    headers: {
      "Authorization": `Zoho-oauthtoken ${token}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      send_from_org_email_id: true,
      to_mail_ids: [customerEmail]
    })
  });

  const emailData = await emailRes.json();
  if (emailData.code !== 0) {
    console.error("Failed to trigger Zoho email, but invoice was created:", emailData.message);
  } else {
    console.log(`✅ Zoho Invoice created and emailed to ${customerEmail}`);
  }
};
