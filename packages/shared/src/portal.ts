import { z } from 'zod';

const portalUrl = z
  .url()
  .max(2000)
  .refine((value) => {
    if (!URL.canParse(value) || value.includes('*')) return false;
    const url = new URL(value);
    return (
      !url.username &&
      !url.password &&
      !url.hash &&
      (url.protocol === 'https:' ||
        (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
    );
  }, '请填写 HTTPS 地址，本机测试可使用 HTTP');
export const portalInputSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    description: z.string().trim().max(500),
    logo: z.union([z.literal(''), portalUrl]),
    loginUrl: portalUrl,
    redirectUri: portalUrl,
    requiresApproval: z.boolean(),
    clientType: z.enum(['confidential', 'public']),
  })
  .strict();
export type PortalInput = z.infer<typeof portalInputSchema>;
export interface PortalApp extends PortalInput {
  id: string;
  synced: boolean;
  retrying: boolean;
  ownerId: string;
  ownerName: string;
  status: string | null;
  rejectionReason: string | null;
}
export interface PortalCredentials {
  issuer: string;
  clientId: string;
  clientSecret?: string;
}
