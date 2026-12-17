import { Component } from "@angular/core";
import { Routes } from "@angular/router";
import { authRoleGuard } from "./auth/auth.guard";
import { flowOpsRoles } from "./auth/auth-session.service";
import { AppComponent } from "./app.component";

@Component({
  standalone: true,
  template: `
    <main>
      <h1>Access denied</h1>
      <p>Your account does not have a FlowOps role that grants dashboard access.</p>
    </main>
  `
})
export class ForbiddenComponent {}

export const appRoutes: Routes = [
  {
    path: "",
    component: AppComponent,
    canActivate: [authRoleGuard],
    data: { roles: [...flowOpsRoles] }
  },
  { path: "forbidden", component: ForbiddenComponent },
  { path: "**", redirectTo: "" }
];
