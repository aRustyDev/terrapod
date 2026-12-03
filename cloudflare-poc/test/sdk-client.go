package main

import (
	"context"
	"fmt"
	tp "github.com/mattrobinsonsre/terrapod/go-terrapod"
	"os"
)

func must(err error) {
	if err != nil {
		panic(err)
	}
}
func main() {
	ctx := context.Background()
	c, err := tp.NewClient(tp.Options{BaseURL: os.Getenv("SDK_BASE"), Token: os.Getenv("SDK_TOKEN")})
	must(err)
	must(c.VersionCheck(ctx))
	if _, err = c.CreateWorkspace(ctx, tp.CreateWorkspaceRequest{Name: "sdk-vcs", VCSConnectionID: "vcs-unsupported"}); err == nil {
		panic("unsupported relationship accepted")
	}
	ws, err := c.CreateWorkspace(ctx, tp.CreateWorkspaceRequest{Name: "sdk-compat", Engine: "terraform", ExecutionMode: "local"})
	must(err)
	if ws.Engine != "terraform" {
		panic("engine mismatch")
	}
	if ws.Name != "sdk-compat" {
		panic("create mismatch")
	}
	found, err := c.GetWorkspace(ctx, ws.ID)
	must(err)
	if found.ID != ws.ID {
		panic("id mismatch")
	}
	found, err = c.GetWorkspaceByName(ctx, ws.Name)
	must(err)
	if found.ID != ws.ID {
		panic("name mismatch")
	}
	list, err := c.ListWorkspaces(ctx, tp.WorkspaceListOptions{Search: "sdk-compat"})
	must(err)
	if len(list.Items) != 1 || list.Items[0].ID != ws.ID {
		panic("list mismatch")
	}
	denied, err := tp.NewClient(tp.Options{BaseURL: os.Getenv("SDK_BASE"), Token: os.Getenv("SDK_DENIED_TOKEN")})
	must(err)
	if _, err = denied.GetWorkspaceByName(ctx, "sdk-limited"); err == nil {
		panic("name lookup without read succeeded")
	} else {
		if _, ok := err.(*tp.NotFoundError); !ok {
			panic(fmt.Sprintf("expected not found, got %T: %v", err, err))
		}
	}
	if _, err = denied.GetWorkspace(ctx, ws.ID); err == nil {
		panic("unauthorized read succeeded")
	}
	if _, err = denied.UpdateWorkspace(ctx, ws.ID, tp.UpdateWorkspaceRequest{Name: "forbidden"}); err == nil {
		panic("unauthorized update succeeded")
	}
	updated, err := c.UpdateWorkspace(ctx, ws.ID, tp.UpdateWorkspaceRequest{Name: "sdk-renamed"})
	must(err)
	if updated.Name != "sdk-renamed" {
		panic("update mismatch")
	}
	must(c.DeleteWorkspace(ctx, ws.ID))
	if _, err = c.GetWorkspace(ctx, ws.ID); err == nil {
		panic("deleted workspace remains")
	}
	fmt.Println("SDK lifecycle passed")
}
