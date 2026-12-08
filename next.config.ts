import type { NextConfig } from "next";

// STATIC_EXPORT=1 builds the UI as plain files for the AWS S3 site (see
// scripts/build_static.ts); the API routes run in Lambda there instead.
const STATIC_EXPORT = process.env.STATIC_EXPORT === "1";

const nextConfig: NextConfig = STATIC_EXPORT
  ? {
      output: "export",
      trailingSlash: true, // about/index.html: S3 website hosting serves directory indexes
      images: { unoptimized: true },
      env: { NEXT_PUBLIC_STATIC_EXPORT: "1" },
    }
  : {
      // Bundle the SQLite DB into the serverless functions — Next won't trace a
      // data file that's only opened at runtime via a path, so include it explicitly.
      // Keys are exact route paths (matched with picomatch against the route),
      // not directory globs — '/api/**' does not reliably match literal routes.
      outputFileTracingIncludes: {
        // /api/geocode and /api/places read the places table, so they need the DB
        // too — geocode previously survived on the statically-analyzable
        // readFileSync of data/zips.csv in lib/geo.ts alone.
        '/api/geocode': ['./data/courses.db'],
        '/api/places': ['./data/courses.db'],
        '/api/course': ['./data/courses.db'],
        '/api/courses': ['./data/courses.db'],
        '/api/search': ['./data/courses.db'],
      },
    };

export default nextConfig;
