import type { MetadataRoute } from 'next';

const BASE_URL = 'https://pndigi.site';

const PUBLIC_ROUTES: Array<{
  path: string;
  changeFrequency: MetadataRoute.Sitemap[number]['changeFrequency'];
  priority: number;
}> = [
  { path: '', changeFrequency: 'hourly', priority: 1.0 },
  { path: '/launchpad', changeFrequency: 'hourly', priority: 0.9 },
  { path: '/trading', changeFrequency: 'hourly', priority: 0.9 },
  { path: '/agent', changeFrequency: 'daily', priority: 0.85 },
  { path: '/kol', changeFrequency: 'hourly', priority: 0.85 },
  { path: '/prop', changeFrequency: 'daily', priority: 0.8 },
  { path: '/leaderboard', changeFrequency: 'hourly', priority: 0.85 },
  { path: '/transparency', changeFrequency: 'hourly', priority: 0.8 },
  { path: '/billing', changeFrequency: 'weekly', priority: 0.75 },
  { path: '/terms', changeFrequency: 'monthly', priority: 0.4 },
];

export default function sitemap(): MetadataRoute.Sitemap {
  const lastModified = new Date();
  return PUBLIC_ROUTES.map((route) => ({
    url: `${BASE_URL}${route.path}`,
    lastModified,
    changeFrequency: route.changeFrequency,
    priority: route.priority,
  }));
}
