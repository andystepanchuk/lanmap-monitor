"""Start the web server: python -m lanmap"""
import os

import uvicorn

if __name__ == "__main__":
    uvicorn.run(
        "lanmap.main:app",
        host=os.environ.get("LANMAP_HOST", "127.0.0.1"),
        port=int(os.environ.get("LANMAP_PORT", "8000")),
    )
