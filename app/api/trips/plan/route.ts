import { getDatabase } from '@/lib/db/index'
import { handleAutonomyPlan } from '@/lib/trips/plan-http'
export const runtime='nodejs'
export const dynamic='force-dynamic'
export async function GET(request:Request){return handleAutonomyPlan(request,getDatabase())}
export async function POST(request:Request){return handleAutonomyPlan(request,getDatabase())}
