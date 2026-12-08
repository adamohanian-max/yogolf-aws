import type { MetadataRoute } from 'next';

// Static so the AWS S3 build (output: 'export') can include it.
export const dynamic = 'force-static';

export default function robots(): MetadataRoute.Robots {
  return {
    rules: { userAgent: '*', allow: '/' },
    sitemap: 'https://yogolf.net/sitemap.xml',
  };
}
