import { queryD1 } from '@/lib/d1Client';

export interface SlimBlogPost {
  id: string;
  title: string;
  category: string;
  date: string;
  excerpt: string;
  image: string;
  createdAt?: string;
  mars_data?: {
    rover?: string;
    camera?: string;
    sol?: number;
  };
  translations?: Record<string, { title?: string; excerpt?: string; content?: string }>;
}

const SELECT_COLS = 'id, title, category, date, excerpt, image, createdAt';

/**
 * Fetch only the exact 14 posts needed for the landing page from Cloudflare D1.
 * Avoids downloading and JSON.parse-ing the 8.8MB data/blog/posts.json on every visit.
 */
export async function fetchHomePostsFromD1(): Promise<{
  fireballPosts: SlimBlogPost[];
  eonetPosts: SlimBlogPost[];
  blogPosts: SlimBlogPost[];
  marsPosts: SlimBlogPost[];
} | null> {
  try {
    const [fbRes, eonetRes, blogRes, marsRes] = await Promise.all([
      queryD1(
        `SELECT ${SELECT_COLS} FROM articles WHERE status = 'Published' AND category IN ('Bola Api & Fireball', 'Fireball', 'Bola Api') ORDER BY createdAt DESC LIMIT 4`
      ),
      queryD1(
        `SELECT ${SELECT_COLS} FROM articles WHERE status = 'Published' AND category IN ('Peristiwa Alam', 'EONET', 'Bencana Alam') ORDER BY createdAt DESC LIMIT 4`
      ),
      queryD1(
        `SELECT ${SELECT_COLS} FROM articles WHERE status = 'Published' AND category != 'Komet & Asteroid' ORDER BY createdAt DESC LIMIT 3`
      ),
      queryD1(
        `SELECT ${SELECT_COLS} FROM articles WHERE status = 'Published' AND category = 'Planet Mars' ORDER BY createdAt DESC LIMIT 3`
      ),
    ]);

    const blogPosts = (blogRes.results || []) as SlimBlogPost[];
    if (blogPosts.length === 0) return null;

    return {
      fireballPosts: (fbRes.results || []) as SlimBlogPost[],
      eonetPosts: (eonetRes.results || []) as SlimBlogPost[],
      blogPosts,
      marsPosts: (marsRes.results || []) as SlimBlogPost[],
    };
  } catch (err) {
    console.warn('[d1Articles] fetchHomePostsFromD1 failed:', err);
    return null;
  }
}

/**
 * Fetch category-filtered article metadata from Cloudflare D1 for listing pages.
 */
export async function fetchCategoryPostsFromD1(options: {
  includeCategories?: string[];
  excludeCategories?: string[];
  limit?: number;
}): Promise<SlimBlogPost[] | null> {
  try {
    const limit = options.limit ?? 100;
    const params: any[] = [];
    let sql = `SELECT ${SELECT_COLS} FROM articles WHERE status = 'Published'`;

    if (options.includeCategories && options.includeCategories.length > 0) {
      const placeholders = options.includeCategories.map(() => '?').join(', ');
      sql += ` AND category IN (${placeholders})`;
      params.push(...options.includeCategories);
    }

    if (options.excludeCategories && options.excludeCategories.length > 0) {
      const placeholders = options.excludeCategories.map(() => '?').join(', ');
      sql += ` AND category NOT IN (${placeholders})`;
      params.push(...options.excludeCategories);
    }

    sql += ` ORDER BY createdAt DESC LIMIT ?`;
    params.push(limit);

    const res = await queryD1(sql, params);
    const rows = (res.results || []) as SlimBlogPost[];
    return rows.length > 0 ? rows : null;
  } catch (err) {
    console.warn('[d1Articles] fetchCategoryPostsFromD1 failed:', err);
    return null;
  }
}
