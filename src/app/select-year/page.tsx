import { redirect } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { getCurrentProfile } from "@/lib/data/profile";
import { currentCalendarYear, getAvailableWorkYears } from "@/lib/work-year";
import { chooseWorkYear } from "@/lib/work-year-actions";

// Shown right after login: which year does the person want to work in?
export default async function SelectYearPage({ searchParams }: { searchParams: Promise<{ next?: string }> }) {
  const profile = await getCurrentProfile();
  if (!profile) redirect("/login");

  const { next } = await searchParams;
  const thisYear = currentCalendarYear();
  const years = await getAvailableWorkYears(thisYear);

  return (
    <div className="flex min-h-screen items-center justify-center bg-muted/40 p-4">
      <Card className="w-full max-w-sm">
        <CardHeader>
          <CardTitle>เลือกปีที่ต้องการทำงาน</CardTitle>
          <CardDescription>ข้อมูลลูกค้า ผู้จำหน่าย และสต๊อกใช้ร่วมกันทุกปี เปลี่ยนปีได้ภายหลังจากแถบด้านบน</CardDescription>
        </CardHeader>
        <CardContent>
          <form action={chooseWorkYear} className="space-y-2">
            {next && <input type="hidden" name="next" value={next} />}
            {years.map((year) => (
              <Button
                key={year}
                type="submit"
                name="year"
                value={String(year)}
                variant={year === thisYear ? "default" : "outline"}
                className="w-full"
              >
                ปี {year + 543}
                {year === thisYear ? " (ปีปัจจุบัน)" : ""}
              </Button>
            ))}
            <Button type="submit" name="year" value="all" variant="ghost" className="w-full">
              ดูทุกปีรวมกัน
            </Button>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
