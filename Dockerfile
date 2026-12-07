FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY app.py ornament_forge.py ./
COPY static ./static
# bytecode at build time, so a cold start doesn't spend its first second compiling
RUN python -m compileall -q app.py ornament_forge.py
ENV FORGE_DATA=/data FORGE_WORKERS=2 PYTHONUNBUFFERED=1
VOLUME /data
EXPOSE 8000
CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8000", "--no-access-log"]
