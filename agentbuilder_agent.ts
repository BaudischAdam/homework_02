import Anthropic from "@anthropic-ai/sdk";
import pg from "pg";

const CONFIG = {
  llm: {
    model: "claude-sonnet-4-20250514",
    maxTokens: 1024,
    temperature: 0.3,
  },
  database: {
    host: process.env.DB_HOST || "localhost",
    port: Number(process.env.DB_PORT) || 5432,
    database: process.env.DB_NAME || "eshop_db",
    user: process.env.DB_USER || "eshop_user",
    password: process.env.DB_PASSWORD || "eshop_password",
  },
};


const pool = new pg.Pool(CONFIG.database);

async function queryDatabase(sql: string, params: any[] = []): Promise<any[]> {
  const client = await pool.connect();
  try {
    const result = await client.query(sql, params);
    return result.rows;
  } finally {
    client.release();
  }
}


const tools: Anthropic.Tool[] = [
  {
    name: "search_products",
    description:
      "Vyhledá produkty v databázi e-shopu podle názvu, kategorie nebo popisu. " +
      "Vrací seznam produktů s cenami, dostupností a popisem.",
    input_schema: {
      type: "object" as const,
      properties: {
        query: {
          type: "string",
          description: "Hledaný výraz - název produktu, kategorie nebo klíčové slovo",
        },
        category: {
          type: "string",
          description: "Filtr podle kategorie (volitelné)",
        },
        max_price: {
          type: "number",
          description: "Maximální cena v Kč (volitelné)",
        },
        limit: {
          type: "number",
          description: "Maximální počet výsledků (výchozí 10)",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "lookup_order",
    description:
      "Vyhledá objednávku podle emailu zákazníka nebo čísla objednávky. " +
      "Vrací stav objednávky, položky, cenu a datum vytvoření.",
    input_schema: {
      type: "object" as const,
      properties: {
        email: {
          type: "string",
          description: "Email zákazníka",
        },
        order_number: {
          type: "string",
          description: "Číslo objednávky (např. ORD-2024-001)",
        },
      },
      required: [],
    },
  },
  {
    name: "calculate_price",
    description:
      "Vypočítá cenu s DPH, slevou nebo celkovou cenu objednávky. " +
      "Podporuje výpočet DPH (21%), procentuálních slev a součtů.",
    input_schema: {
      type: "object" as const,
      properties: {
        base_price: {
          type: "number",
          description: "Základní cena bez DPH v Kč",
        },
        quantity: {
          type: "number",
          description: "Počet kusů (výchozí 1)",
        },
        discount_percent: {
          type: "number",
          description: "Sleva v procentech (volitelné, 0-100)",
        },
        include_vat: {
          type: "boolean",
          description: "Přidat DPH 21% (výchozí true)",
        },
      },
      required: ["base_price"],
    },
  },
];


async function searchProducts(input: {
  query: string;
  category?: string;
  max_price?: number;
  limit?: number;
}): Promise<string> {
  const limit = input.limit || 10;
  let sql = `
    SELECT id, name, category, price, stock, description
    FROM products
    WHERE (name ILIKE $1 OR description ILIKE $1 OR category ILIKE $1)
  `;
  const params: any[] = [`%${input.query}%`];

  if (input.category) {
    sql += ` AND category ILIKE $${params.length + 1}`;
    params.push(`%${input.category}%`);
  }
  if (input.max_price) {
    sql += ` AND price <= $${params.length + 1}`;
    params.push(input.max_price);
  }
  sql += ` ORDER BY stock DESC, price ASC LIMIT $${params.length + 1}`;
  params.push(limit);

  const rows = await queryDatabase(sql, params);

  if (rows.length === 0) {
    return JSON.stringify({ message: "Žádné produkty nenalezeny", results: [] });
  }

  return JSON.stringify({
    message: `Nalezeno ${rows.length} produktů`,
    results: rows.map((r) => ({
      id: r.id,
      name: r.name,
      category: r.category,
      price: `${r.price} Kč`,
      price_with_vat: `${Math.round(r.price * 1.21)} Kč`,
      in_stock: r.stock > 0,
      stock_count: r.stock,
      description: r.description,
    })),
  });
}

async function lookupOrder(input: {
  email?: string;
  order_number?: string;
}): Promise<string> {
  if (!input.email && !input.order_number) {
    return JSON.stringify({
      error: "Zadejte email zákazníka nebo číslo objednávky",
    });
  }

  let sql: string;
  let params: any[];

  if (input.order_number) {
    sql = `
      SELECT o.id, o.order_number, o.status, o.created_at, o.total_price,
             c.name as customer_name, c.email,
             json_agg(json_build_object(
               'product', p.name,
               'quantity', oi.quantity,
               'unit_price', oi.unit_price
             )) as items
      FROM orders o
      JOIN customers c ON o.customer_id = c.id
      JOIN order_items oi ON oi.order_id = o.id
      JOIN products p ON oi.product_id = p.id
      WHERE o.order_number = $1
      GROUP BY o.id, c.name, c.email
    `;
    params = [input.order_number];
  } else {
    sql = `
      SELECT o.id, o.order_number, o.status, o.created_at, o.total_price,
             c.name as customer_name, c.email,
             json_agg(json_build_object(
               'product', p.name,
               'quantity', oi.quantity,
               'unit_price', oi.unit_price
             )) as items
      FROM orders o
      JOIN customers c ON o.customer_id = c.id
      JOIN order_items oi ON oi.order_id = o.id
      JOIN products p ON oi.product_id = p.id
      WHERE c.email = $1
      GROUP BY o.id, c.name, c.email
      ORDER BY o.created_at DESC
      LIMIT 5
    `;
    params = [input.email!];
  }

  const rows = await queryDatabase(sql, params);

  if (rows.length === 0) {
    return JSON.stringify({ message: "Objednávka nenalezena", results: [] });
  }

  const statusMap: Record<string, string> = {
    pending: "Čeká na zpracování",
    processing: "Zpracovává se",
    shipped: "Odesláno",
    delivered: "Doručeno",
    cancelled: "Zrušeno",
  };

  return JSON.stringify({
    message: `Nalezeno ${rows.length} objednávek`,
    results: rows.map((r) => ({
      order_number: r.order_number,
      status: statusMap[r.status] || r.status,
      date: new Date(r.created_at).toLocaleDateString("cs-CZ"),
      total_price: `${r.total_price} Kč`,
      customer: r.customer_name,
      items: r.items,
    })),
  });
}

function calculatePrice(input: {
  base_price: number;
  quantity?: number;
  discount_percent?: number;
  include_vat?: boolean;
}): string {
  const quantity = input.quantity || 1;
  const discount = input.discount_percent || 0;
  const includeVat = input.include_vat !== false;

  const subtotal = input.base_price * quantity;
  const discountAmount = subtotal * (discount / 100);
  const afterDiscount = subtotal - discountAmount;
  const vat = includeVat ? afterDiscount * 0.21 : 0;
  const total = afterDiscount + vat;

  return JSON.stringify({
    base_price: `${input.base_price} Kč`,
    quantity,
    subtotal: `${Math.round(subtotal)} Kč`,
    discount: discount > 0 ? `${discount}% (-${Math.round(discountAmount)} Kč)` : "Žádná",
    price_without_vat: `${Math.round(afterDiscount)} Kč`,
    vat: includeVat ? `21% (+${Math.round(vat)} Kč)` : "Není zahrnuta",
    total: `${Math.round(total)} Kč`,
  });
}

async function executeTool(
  name: string,
  input: Record<string, any>
): Promise<string> {
  switch (name) {
    case "search_products":
      return await searchProducts(input as any);
    case "lookup_order":
      return await lookupOrder(input as any);
    case "calculate_price":
      return calculatePrice(input as any);
    default:
      return JSON.stringify({ error: `Neznámý nástroj: ${name}` });
  }
}


const SYSTEM_PROMPT = `Jsi AI asistent zákaznické podpory českého e-shopu. Tvým úkolem je pomáhat zákazníkům s dotazy o produktech, objednávkách a cenách.

Máš k dispozici tyto nástroje:
1. search_products - vyhledání produktů v databázi
2. lookup_order - kontrola stavu objednávky
3. calculate_price - výpočet cen, slev a DPH

Pravidla:
- Odpovídej ČESKY, stručně a profesionálně
- VŽDY používej data z databáze, nevymýšlej si
- Pokud zákazník hledá produkt, použij search_products
- Pokud se ptá na objednávku, použij lookup_order
- Pro výpočty cen použij calculate_price
- Ceny uváděj s DPH (21%)
- Pokud nemáš dostatek informací, zdvořile se zeptej`;

interface Message {
  role: "user" | "assistant";
  content: string | Anthropic.ContentBlock[];
}

class CustomerSupportAgent {
  private client: Anthropic;
  private conversationHistory: Message[] = [];

  constructor() {
    this.client = new Anthropic();
  }

  async chat(userMessage: string): Promise<string> {

    this.conversationHistory.push({
      role: "user",
      content: userMessage,
    });

    let response = await this.client.messages.create({
      model: CONFIG.llm.model,
      max_tokens: CONFIG.llm.maxTokens,
      temperature: CONFIG.llm.temperature,
      system: SYSTEM_PROMPT,
      tools,
      messages: this.conversationHistory,
    });

    while (response.stop_reason === "tool_use") {
      const assistantContent = response.content;
      this.conversationHistory.push({
        role: "assistant",
        content: assistantContent,
      });

      const toolResults: Anthropic.ToolResultBlockParam[] = [];
      for (const block of assistantContent) {
        if (block.type === "tool_use") {
          console.log(`  [Tool] ${block.name}(${JSON.stringify(block.input)})`);
          const result = await executeTool(
            block.name,
            block.input as Record<string, any>
          );
          console.log(`  [Result] ${result.substring(0, 200)}...`);
          toolResults.push({
            type: "tool_result",
            tool_use_id: block.id,
            content: result,
          });
        }
      }


      this.conversationHistory.push({
        role: "user",
        content: toolResults,
      });

      response = await this.client.messages.create({
        model: CONFIG.llm.model,
        max_tokens: CONFIG.llm.maxTokens,
        temperature: CONFIG.llm.temperature,
        system: SYSTEM_PROMPT,
        tools,
        messages: this.conversationHistory,
      });
    }


    const textBlocks = response.content.filter(
      (block): block is Anthropic.TextBlock => block.type === "text"
    );
    const finalAnswer = textBlocks.map((b) => b.text).join("\n");

    this.conversationHistory.push({
      role: "assistant",
      content: response.content,
    });

    return finalAnswer;
  }

  resetConversation(): void {
    this.conversationHistory = [];
  }
}


async function main() {
  const agent = new CustomerSupportAgent();

  console.log("===========================================");
  console.log("  AI Zákaznická podpora - AgentBuilder");
  console.log("===========================================");
  console.log("Napište dotaz (nebo 'quit' pro ukončení)\n");

  const readline = await import("readline");
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  const askQuestion = (): void => {
    rl.question("Vy: ", async (input: string) => {
      const trimmed = input.trim();
      if (trimmed.toLowerCase() === "quit") {
        console.log("\nDěkujeme za použití zákaznické podpory!");
        rl.close();
        await pool.end();
        return;
      }

      if (!trimmed) {
        askQuestion();
        return;
      }

      try {
        console.log("\n[Agent zpracovává dotaz...]");
        const response = await agent.chat(trimmed);
        console.log(`\nAgent: ${response}\n`);
      } catch (error) {
        console.error("\n[Chyba]:", (error as Error).message, "\n");
      }

      askQuestion();
    });
  };

  askQuestion();
}

main();
