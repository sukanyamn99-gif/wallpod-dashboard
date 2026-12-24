import { redirect } from "next/navigation";
import { Download, Plus, Upload } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { getFullProjectReport } from "@/lib/data/project-sales";
import { getWorkYear } from "@/lib/work-year";
import { getCurrentProfile } from "@/lib/data/profile";
import { canAccessPage, canSeeProjectCosts } from "@/lib/permissions";
import { ProjectsTable } from "./projects-table";

export default async function ProjectSalesPage() {
  const profile = await getCurrentProfile();
  if (!profile) redirect("/login");
  if (!canAccessPage(profile.role, "/dashboard/project-sales")) redirect("/dashboard/sales");

  const { categories, rows: projects } = await getFullProjectReport(await getWorkYear());

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start gap-4">
        <div>
          <h1 className="text-2xl font-semibold">Project Sales (สรุปยอดขาย)</h1>
          <p className="text-sm text-muted-foreground">
            รายงานงานขายทั้งหมด — ข้อมูลนี้เชื่อมกับ Sales Dashboard โดยตรง
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" nativeButton={false} render={<a href="/api/export-projects" download />}>
            <Download className="h-4 w-4" />
            Export Excel
          </Button>
          {profile.role === "owner" && (
            <Button variant="outline" nativeButton={false} render={<a href="/dashboard/project-sales/import" />}>
              <Upload className="h-4 w-4" />
              Import Excel
            </Button>
          )}
          <Button nativeButton={false} render={<a href="/dashboard/project-sales/new" />}>
            <Plus className="h-4 w-4" />
            เพิ่ม Project
          </Button>
        </div>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>งานขายทั้งหมด ({projects.length})</CardTitle>
        </CardHeader>
        <CardContent>
          <ProjectsTable projects={projects} categories={categories} canSeeCosts={canSeeProjectCosts(profile.role)} />
        </CardContent>
      </Card>
    </div>
  );
}
